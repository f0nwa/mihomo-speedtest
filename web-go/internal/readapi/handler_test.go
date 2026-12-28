package readapi

import (
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
)

const testSessionCookie = "mst_session=test-pilot-session"

func newTestConfig(t *testing.T) Config {
	t.Helper()
	dir := t.TempDir()
	return Config{
		StatsPath:    filepath.Join(dir, "stats.json"),
		ProgressPath: filepath.Join(dir, "progress.json"),
		LockPath:     filepath.Join(dir, "mst.lock"),
		Authorize: func(r *http.Request) bool {
			c, err := r.Cookie("mst_session")
			return err == nil && c.Value == "test-pilot-session"
		},
	}
}

func TestUnauthorizedRejected(t *testing.T) {
	cfg := newTestConfig(t)
	if err := os.WriteFile(cfg.StatsPath, []byte(`{"secret":"no-leak"}`), 0o600); err != nil {
		t.Fatal(err)
	}
	h := NewHandler(cfg)

	for _, path := range []string{"/api/stats", "/api/progress", "/api/run"} {
		rec := httptest.NewRecorder()
		req := httptest.NewRequest(http.MethodGet, path, nil)
		h.ServeHTTP(rec, req)
		if rec.Code != http.StatusUnauthorized {
			t.Fatalf("%s: got status %d, want 401", path, rec.Code)
		}
		if got := rec.Header().Get("Cache-Control"); got != "no-store" {
			t.Fatalf("%s: got Cache-Control %q, want no-store", path, got)
		}
		if bytes.Contains(rec.Body.Bytes(), []byte("no-leak")) {
			t.Fatalf("%s: leaked protected body", path)
		}
	}
}

func TestStatsAndProgressEmptyAndFixture(t *testing.T) {
	cfg := newTestConfig(t)
	h := NewHandler(cfg)

	for _, tc := range []struct {
		path string
		file string
		body string
	}{
		{"/api/stats", cfg.StatsPath, `{"runs":{"total":5},"winners":["N1"]}`},
		{"/api/progress", cfg.ProgressPath, `{"phase":"speed","done":3,"total":10}`},
	} {
		// Отсутствие файла -> 200 и {}.
		rec := httptest.NewRecorder()
		req := httptest.NewRequest(http.MethodGet, tc.path, nil)
		req.Header.Set("Cookie", testSessionCookie)
		h.ServeHTTP(rec, req)
		if rec.Code != http.StatusOK {
			t.Fatalf("%s empty: got %d, want 200", tc.path, rec.Code)
		}
		if got := rec.Header().Get("Content-Type"); got != "application/json; charset=utf-8" {
			t.Fatalf("%s empty: got Content-Type %q", tc.path, got)
		}
		if got := rec.Header().Get("Cache-Control"); got != "no-store" {
			t.Fatalf("%s empty: got Cache-Control %q", tc.path, got)
		}
		if strings.TrimSpace(rec.Body.String()) != "{}" {
			t.Fatalf("%s empty: got body %q, want {}", tc.path, rec.Body.String())
		}

		// Записываем фикстуру -> GET и HEAD.
		if err := os.WriteFile(tc.file, []byte(tc.body), 0o600); err != nil {
			t.Fatal(err)
		}
		rec = httptest.NewRecorder()
		req = httptest.NewRequest(http.MethodGet, tc.path, nil)
		req.Header.Set("Cookie", testSessionCookie)
		h.ServeHTTP(rec, req)
		if rec.Code != http.StatusOK || rec.Body.String() != tc.body {
			t.Fatalf("%s fixture: code=%d body=%q", tc.path, rec.Code, rec.Body.String())
		}

		recHead := httptest.NewRecorder()
		reqHead := httptest.NewRequest(http.MethodHead, tc.path, nil)
		reqHead.Header.Set("Cookie", testSessionCookie)
		h.ServeHTTP(recHead, reqHead)
		if recHead.Code != http.StatusOK {
			t.Fatalf("%s HEAD: got %d, want 200", tc.path, recHead.Code)
		}
		if recHead.Body.Len() != 0 {
			t.Fatalf("%s HEAD: expected empty body, got %d bytes", tc.path, recHead.Body.Len())
		}
		if got := recHead.Header().Get("Content-Length"); got != strconv.Itoa(len(tc.body)) {
			t.Fatalf("%s HEAD: got Content-Length %q, want %d", tc.path, got, len(tc.body))
		}
	}
}

func TestLargeJSONFixture(t *testing.T) {
	cfg := newTestConfig(t)
	items := make([]map[string]any, 2000)
	for i := range items {
		items[i] = map[string]any{
			"name":      fmt.Sprintf("[sub1] Node-%04d", i),
			"wins":      i % 20,
			"last_mbps": float64(i%100) + 0.5,
			"recent":    "11111111110111111111",
		}
	}
	payload, err := json.Marshal(map[string]any{"nodes": items})
	if err != nil {
		t.Fatal(err)
	}
	if len(payload) < 128*1024 {
		t.Fatalf("expected large payload >= 128KiB, got %d", len(payload))
	}
	if err := os.WriteFile(cfg.StatsPath, payload, 0o600); err != nil {
		t.Fatal(err)
	}

	srv := httptest.NewServer(NewHandler(cfg))
	defer srv.Close()

	req, _ := http.NewRequest(http.MethodGet, srv.URL+"/api/stats", nil)
	req.Header.Set("Cookie", testSessionCookie)
	resp, err := srv.Client().Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	body, err := io.ReadAll(resp.Body)
	if err != nil {
		t.Fatal(err)
	}
	if resp.StatusCode != http.StatusOK || !bytes.Equal(body, payload) {
		t.Fatalf("large JSON mismatch: status=%d len=%d want=%d", resp.StatusCode, len(body), len(payload))
	}
}

func TestRunEndpointStates(t *testing.T) {
	cfg := newTestConfig(t)
	cfg.Alive = func(pid int) bool { return pid == 4242 }
	h := NewHandler(cfg)

	check := func(wantRunning bool) {
		t.Helper()
		rec := httptest.NewRecorder()
		req := httptest.NewRequest(http.MethodGet, "/api/run", nil)
		req.Header.Set("Cookie", testSessionCookie)
		h.ServeHTTP(rec, req)
		if rec.Code != http.StatusOK {
			t.Fatalf("got status %d, want 200", rec.Code)
		}
		var got struct {
			Running bool `json:"running"`
			Started bool `json:"started"`
		}
		if err := json.Unmarshal(rec.Body.Bytes(), &got); err != nil {
			t.Fatalf("bad json %q: %v", rec.Body.String(), err)
		}
		if got.Running != wantRunning || got.Started {
			t.Fatalf("got %+v, want running=%v started=false", got, wantRunning)
		}
	}

	check(false)

	if err := os.Symlink("4242", cfg.LockPath+".start"); err != nil {
		t.Fatal(err)
	}
	check(true)
	_ = os.Remove(cfg.LockPath + ".start")
	check(false)

	if err := os.MkdirAll(cfg.LockPath, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(cfg.LockPath, "pid"), []byte("4242\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	check(true)
}

func TestNoMethodOverrideAndNoArbitraryPaths(t *testing.T) {
	cfg := newTestConfig(t)
	h := NewHandler(cfg)

	// POST/PUT/DELETE/PATCH запрещены даже с заголовками подмены метода.
	for _, method := range []string{http.MethodPost, http.MethodPut, http.MethodDelete, http.MethodPatch} {
		for _, path := range []string{"/api/stats", "/api/progress", "/api/run"} {
			rec := httptest.NewRecorder()
			req := httptest.NewRequest(method, path+"?_method=GET", nil)
			req.Header.Set("Cookie", testSessionCookie)
			req.Header.Set("X-HTTP-Method-Override", "GET")
			req.Header.Set("X-Method-Override", "GET")
			h.ServeHTTP(rec, req)
			if rec.Code != http.StatusMethodNotAllowed {
				t.Fatalf("%s %s: got %d, want 405", method, path, rec.Code)
			}
			if got := rec.Header().Get("Allow"); got != "GET, HEAD" {
				t.Fatalf("%s %s: got Allow %q, want GET, HEAD", method, path, got)
			}
		}
	}

	// Произвольные пути и path traversal не обслуживаются.
	for _, path := range []string{"/", "/api/unknown", "/api/stats/extra", "/api/stats/../../etc/passwd", "/etc/passwd"} {
		rec := httptest.NewRecorder()
		req := httptest.NewRequest(http.MethodGet, path, nil)
		req.Header.Set("Cookie", testSessionCookie)
		h.ServeHTTP(rec, req)
		if rec.Code != http.StatusNotFound && rec.Code != http.StatusForbidden {
			t.Fatalf("path %q: got %d, want 404 or 403", path, rec.Code)
		}
	}
}

func TestConcurrentReadsDuringAtomicReplace(t *testing.T) {
	cfg := newTestConfig(t)
	if err := os.WriteFile(cfg.StatsPath, []byte(`{"gen":0,"data":"initial"}`), 0o600); err != nil {
		t.Fatal(err)
	}
	srv := httptest.NewServer(NewHandler(cfg))
	defer srv.Close()

	var stop atomic.Bool
	var writeErr atomic.Value
	var wg sync.WaitGroup

	// Фоновая атомарная замена stats.json через временный файл + Rename.
	wg.Add(1)
	go func() {
		defer wg.Done()
		dir := filepath.Dir(cfg.StatsPath)
		for gen := 1; !stop.Load(); gen++ {
			tmp := filepath.Join(dir, fmt.Sprintf(".stats-tmp-%d", gen))
			data := []byte(fmt.Sprintf(`{"gen":%d,"pad":"%s"}`, gen, strings.Repeat("x", 1024)))
			if err := os.WriteFile(tmp, data, 0o600); err != nil {
				writeErr.Store(err)
				return
			}
			if err := os.Rename(tmp, cfg.StatsPath); err != nil {
				writeErr.Store(err)
				return
			}
		}
	}()

	const readers = 4
	const readsPerWorker = 100
	var readWG sync.WaitGroup
	errCh := make(chan error, readers)

	for r := 0; r < readers; r++ {
		readWG.Add(1)
		go func() {
			defer readWG.Done()
			client := &http.Client{}
			for i := 0; i < readsPerWorker; i++ {
				req, _ := http.NewRequest(http.MethodGet, srv.URL+"/api/stats", nil)
				req.Header.Set("Cookie", testSessionCookie)
				resp, err := client.Do(req)
				if err != nil {
					errCh <- err
					return
				}
				body, err := io.ReadAll(resp.Body)
				resp.Body.Close()
				if err != nil {
					errCh <- err
					return
				}
				if resp.StatusCode != http.StatusOK {
					errCh <- fmt.Errorf("unexpected status %d", resp.StatusCode)
					return
				}
				var parsed map[string]any
				if err := json.Unmarshal(body, &parsed); err != nil {
					errCh <- fmt.Errorf("corrupted json during replace: %v", err)
					return
				}
			}
		}()
	}

	readWG.Wait()
	stop.Store(true)
	wg.Wait()

	close(errCh)
	for err := range errCh {
		t.Fatal(err)
	}
	if v := writeErr.Load(); v != nil {
		t.Fatalf("atomic writer failed: %v", v)
	}
}

func makeBenchHandler(b *testing.B) (http.Handler, *httptest.Server) {
	b.Helper()
	dir := b.TempDir()
	statsPath := filepath.Join(dir, "stats.json")
	progressPath := filepath.Join(dir, "progress.json")
	lockPath := filepath.Join(dir, "mst.lock")

	// ~11.6 КиБ, как в базовом замере Python (docs/research/16-база-веб-сервера.md).
	statsPayload := []byte(fmt.Sprintf(`{"generated_at":"2026-12-28 15:02:00","pad":"%s"}`, strings.Repeat("a", 11600)))
	if err := os.WriteFile(statsPath, statsPayload, 0o600); err != nil {
		b.Fatal(err)
	}
	if err := os.WriteFile(progressPath, []byte(`{"phase":"idle","done":27,"total":27,"winners":15}`), 0o600); err != nil {
		b.Fatal(err)
	}

	h := NewHandler(Config{
		StatsPath:    statsPath,
		ProgressPath: progressPath,
		LockPath:     lockPath,
		Authorize: func(r *http.Request) bool {
			c, err := r.Cookie("mst_session")
			return err == nil && c.Value == "test-pilot-session"
		},
	})
	srv := httptest.NewServer(h)
	b.Cleanup(srv.Close)
	return h, srv
}

func BenchmarkHandlerStats(b *testing.B) {
	h, _ := makeBenchHandler(b)
	req := httptest.NewRequest(http.MethodGet, "/api/stats", nil)
	req.Header.Set("Cookie", testSessionCookie)
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, req)
		if rec.Code != http.StatusOK {
			b.Fatalf("status=%d", rec.Code)
		}
	}
}

func BenchmarkHandlerProgress(b *testing.B) {
	h, _ := makeBenchHandler(b)
	req := httptest.NewRequest(http.MethodGet, "/api/progress", nil)
	req.Header.Set("Cookie", testSessionCookie)
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, req)
		if rec.Code != http.StatusOK {
			b.Fatalf("status=%d", rec.Code)
		}
	}
}

func BenchmarkHandlerRun(b *testing.B) {
	h, _ := makeBenchHandler(b)
	req := httptest.NewRequest(http.MethodGet, "/api/run", nil)
	req.Header.Set("Cookie", testSessionCookie)
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, req)
		if rec.Code != http.StatusOK {
			b.Fatalf("status=%d", rec.Code)
		}
	}
}

func BenchmarkHTTPKeepAliveStats(b *testing.B) {
	_, srv := makeBenchHandler(b)
	client := srv.Client()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		req, _ := http.NewRequest(http.MethodGet, srv.URL+"/api/stats", nil)
		req.Header.Set("Cookie", testSessionCookie)
		resp, err := client.Do(req)
		if err != nil {
			b.Fatal(err)
		}
		_, _ = io.Copy(io.Discard, resp.Body)
		resp.Body.Close()
	}
}

func BenchmarkHTTPKeepAliveRun(b *testing.B) {
	_, srv := makeBenchHandler(b)
	client := srv.Client()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		req, _ := http.NewRequest(http.MethodGet, srv.URL+"/api/run", nil)
		req.Header.Set("Cookie", testSessionCookie)
		resp, err := client.Do(req)
		if err != nil {
			b.Fatal(err)
		}
		_, _ = io.Copy(io.Discard, resp.Body)
		resp.Body.Close()
	}
}
