package main

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"mihomo-speedtest/web-go/internal/auth"
)

func newTestServerConfig(t *testing.T) ServerConfig {
	t.Helper()
	base := t.TempDir()
	appDir := filepath.Join(base, "app")
	docroot := filepath.Join(base, "www")
	stateDir := filepath.Join(base, "state")
	runtimeDir := filepath.Join(base, "runtime")
	tmpRoot := filepath.Join(base, "tmp")

	for _, d := range []string{appDir, docroot, stateDir, runtimeDir, tmpRoot} {
		if err := os.MkdirAll(d, 0o700); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.WriteFile(filepath.Join(appDir, "stats_index.html"), []byte("<!doctype html><div>spa</div>\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(appDir, "stats_style.css"), []byte("body{}\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(appDir, "stats_app.js"), []byte("console.log('ok');\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(appDir, "secret.txt"), []byte("must-not-serve\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(docroot, "stats.json"), []byte(`{"ok":true}`), 0o600); err != nil {
		t.Fatal(err)
	}

	return ServerConfig{
		Docroot:         docroot,
		AppDir:          appDir,
		AuthStateDir:    stateDir,
		AuthRuntimeDir:  runtimeDir,
		ProgressPath:    filepath.Join(tmpRoot, "progress.json"),
		LockPath:        filepath.Join(tmpRoot, "mst.lock"),
		ReadTimeout:     5 * time.Second,
		ShutdownTimeout: 3 * time.Second,
		SetupIterations: auth.PBKDF2MinIterations,
	}
}

func TestParseArgs(t *testing.T) {
	opts, err := parseArgs([]string{"-f", "-p", "127.0.0.1:8899", "-h", "/tmp/www", "-c", "/tmp/httpd.conf"})
	if err != nil {
		t.Fatalf("parseArgs failed: %v", err)
	}
	if opts.BindAddr != "127.0.0.1:8899" || opts.Docroot != "/tmp/www" {
		t.Fatalf("unexpected opts: %+v", opts)
	}

	opts2, err := parseArgs([]string{"-p", "8899", "-h", "/tmp/www"})
	if err != nil {
		t.Fatalf("parseArgs port-only failed: %v", err)
	}
	if opts2.BindAddr != "0.0.0.0:8899" {
		t.Fatalf("expected 0.0.0.0:8899, got %q", opts2.BindAddr)
	}

	if _, err := parseArgs([]string{"-f"}); err == nil {
		t.Fatal("missing -p/-h must fail")
	}
}

func TestAuthFlowStaticSPAHeadersAndBodyLimits(t *testing.T) {
	cfg := newTestServerConfig(t)
	srv := httptest.NewServer(NewHandler(cfg))
	defer srv.Close()

	client := &http.Client{
		CheckRedirect: func(req *http.Request, via []*http.Request) error {
			return http.ErrUseLastResponse
		},
	}

	do := func(method, path string, body []byte, headers map[string]string) (*http.Response, []byte) {
		t.Helper()
		var r io.Reader
		if body != nil {
			r = bytes.NewReader(body)
		}
		req, err := http.NewRequest(method, srv.URL+path, r)
		if err != nil {
			t.Fatal(err)
		}
		for k, v := range headers {
			req.Header.Set(k, v)
		}
		resp, err := client.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		data, err := io.ReadAll(resp.Body)
		resp.Body.Close()
		if err != nil {
			t.Fatal(err)
		}
		return resp, data
	}

	// 1. Uninitialized: /api/auth/status -> 503, /api/stats -> 503, /stats -> 503, /app.js -> 200.
	resp, data := do("GET", "/api/auth/status", nil, nil)
	if resp.StatusCode != 503 || !bytes.Contains(data, []byte("uninitialized")) {
		t.Fatalf("uninitialized status: %d %s", resp.StatusCode, data)
	}
	if resp.Header.Get("Cache-Control") != "no-store" {
		t.Fatalf("missing no-store header")
	}
	resp, _ = do("GET", "/api/stats", nil, nil)
	if resp.StatusCode != 503 {
		t.Fatalf("/api/stats uninitialized: got %d", resp.StatusCode)
	}
	resp, _ = do("GET", "/stats", nil, nil)
	if resp.StatusCode != 503 {
		t.Fatalf("/stats uninitialized: got %d", resp.StatusCode)
	}
	resp, data = do("GET", "/app.js", nil, nil)
	if resp.StatusCode != 200 || !bytes.Contains(data, []byte("console.log")) {
		t.Fatalf("/app.js public asset failed: %d %s", resp.StatusCode, data)
	}
	// POST к публичному ресурсу без сессии -> 401.
	resp, _ = do("POST", "/app.js", nil, nil)
	if resp.StatusCode != 401 {
		t.Fatalf("POST /app.js without session: got %d, want 401", resp.StatusCode)
	}

	// 2. Setup mode: reset -> /stats редиректит на /setup.
	setupCode, err := auth.ResetAuth(cfg.AuthStateDir, cfg.AuthRuntimeDir)
	if err != nil {
		t.Fatal(err)
	}
	resp, _ = do("GET", "/stats", nil, nil)
	if resp.StatusCode != 302 || resp.Header.Get("Location") != "/setup" {
		t.Fatalf("setup redirect: %d %q", resp.StatusCode, resp.Header.Get("Location"))
	}

	// Неверный setup-код -> 401.
	badSetup, _ := json.Marshal(map[string]string{
		"code": "wrong", "username": "admin", "password": "secret", "password_confirm": "secret",
	})
	resp, _ = do("POST", "/api/auth/setup", badSetup, map[string]string{"Content-Type": "application/json"})
	if resp.StatusCode != 401 {
		t.Fatalf("bad setup code: got %d, want 401", resp.StatusCode)
	}

	// Верный setup -> 200, Set-Cookie HttpOnly SameSite=Strict, CSRF.
	goodSetup, _ := json.Marshal(map[string]string{
		"code": setupCode, "username": "admin", "password": "secret", "password_confirm": "secret",
	})
	resp, data = do("POST", "/api/auth/setup", goodSetup, map[string]string{"Content-Type": "application/json"})
	if resp.StatusCode != 200 {
		t.Fatalf("setup failed: %d %s", resp.StatusCode, data)
	}
	setCookie := resp.Header.Get("Set-Cookie")
	if !strings.Contains(setCookie, "mst_session=") || !strings.Contains(setCookie, "HttpOnly") || !strings.Contains(setCookie, "SameSite=Strict") {
		t.Fatalf("bad Set-Cookie: %q", setCookie)
	}
	cookieHeader := strings.Split(setCookie, ";")[0]
	var setupResp struct {
		CSRF string `json:"csrf"`
	}
	if err := json.Unmarshal(data, &setupResp); err != nil || setupResp.CSRF == "" {
		t.Fatalf("missing csrf: %s", data)
	}

	// 3. Авторизованный доступ, HEAD, SPA, только разрешённые файлы, неизвестный API -> 501.
	authHdr := map[string]string{"Cookie": cookieHeader}
	resp, data = do("GET", "/api/stats", nil, authHdr)
	if resp.StatusCode != 200 || string(data) != `{"ok":true}` {
		t.Fatalf("/api/stats auth: %d %s", resp.StatusCode, data)
	}
	resp, data = do("HEAD", "/api/stats", nil, authHdr)
	if resp.StatusCode != 200 || len(data) != 0 || resp.Header.Get("Content-Length") != "11" {
		t.Fatalf("HEAD /api/stats: %d len=%d cl=%q", resp.StatusCode, len(data), resp.Header.Get("Content-Length"))
	}
	// Неизвестный /api/... -> 501.
	resp, _ = do("GET", "/api/does-not-exist", nil, authHdr)
	if resp.StatusCode != 501 {
		t.Fatalf("unknown /api: got %d, want 501", resp.StatusCode)
	}
	// /cgi-bin/... -> 404.
	resp, _ = do("GET", "/cgi-bin/test", nil, authHdr)
	if resp.StatusCode != 404 {
		t.Fatalf("/cgi-bin: got %d, want 404", resp.StatusCode)
	}
	// Неразрешённый файл (secret.txt) отдаёт SPA index.html, а не содержимое secret.txt!
	resp, data = do("GET", "/secret.txt", nil, authHdr)
	if resp.StatusCode != 200 || bytes.Contains(data, []byte("must-not-serve")) || !bytes.Contains(data, []byte("<div>spa</div>")) {
		t.Fatalf("arbitrary file leaked or SPA broken: %d %s", resp.StatusCode, data)
	}
	// Path traversal -> 403.
	resp, _ = do("GET", "/../secret.txt", nil, authHdr)
	if resp.StatusCode != 403 {
		t.Fatalf("path traversal: got %d, want 403", resp.StatusCode)
	}

	// 4. CSRF проверка на мутирующий запрос и лимит тела 413.
	resp, _ = do("POST", "/app.js", nil, authHdr)
	if resp.StatusCode != 403 {
		t.Fatalf("POST /app.js without CSRF: got %d, want 403", resp.StatusCode)
	}
	resp, _ = do("POST", "/app.js", nil, map[string]string{"Cookie": cookieHeader, "X-CSRF-Token": setupResp.CSRF})
	if resp.StatusCode != 405 {
		t.Fatalf("POST /app.js with CSRF: got %d, want 405", resp.StatusCode)
	}

	tooBig := bytes.Repeat([]byte("x"), authBodyLimit+100)
	resp, _ = do("POST", "/api/auth/login", tooBig, map[string]string{"Content-Type": "application/json"})
	if resp.StatusCode != 413 {
		t.Fatalf("oversized login body: got %d, want 413", resp.StatusCode)
	}

	// 5. POST /api/run уходит в CGI-скрипт stats_run.sh (с валидным CSRF).
	runScript := filepath.Join(cfg.AppDir, "stats_run.sh")
	if err := os.WriteFile(runScript, []byte("#!/bin/sh\nprintf 'Content-Type: application/json; charset=utf-8\\n\\n{\"running\":true,\"started\":true}\\n'\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	resp, data = do("POST", "/api/run", nil, map[string]string{"Cookie": cookieHeader, "X-CSRF-Token": setupResp.CSRF})
	if resp.StatusCode != 200 || !bytes.Contains(data, []byte(`"started":true`)) {
		t.Fatalf("POST /api/run via CGI failed: %d %s", resp.StatusCode, data)
	}

	// 6. Logout очищает cookie и закрывает сессию.
	resp, _ = do("POST", "/api/auth/logout", nil, map[string]string{"Cookie": cookieHeader, "X-CSRF-Token": setupResp.CSRF})
	if resp.StatusCode != 200 || !strings.Contains(resp.Header.Get("Set-Cookie"), "Max-Age=0") {
		t.Fatalf("logout failed: %d %q", resp.StatusCode, resp.Header.Get("Set-Cookie"))
	}
	resp, _ = do("GET", "/api/stats", nil, authHdr)
	if resp.StatusCode != 401 {
		t.Fatalf("session active after logout: got %d", resp.StatusCode)
	}
}

func TestGracefulShutdownAndSelfRestartNoDeadlock(t *testing.T) {
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	addr := ln.Addr().String()

	stopCh := make(chan struct{}, 1)
	inFlightEntered := make(chan struct{})
	releaseInFlight := make(chan struct{})

	mux := http.NewServeMux()
	mux.HandleFunc("/idle", func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte("idle-ok"))
	})
	mux.HandleFunc("/self-restart", func(w http.ResponseWriter, r *http.Request) {
		// Имитация self-restart: HTTP-обработчик инициирует остановку собственного сервера.
		select {
		case stopCh <- struct{}{}:
		default:
		}
		close(inFlightEntered)
		<-releaseInFlight
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte("restart-ack"))
	})

	srv := &http.Server{
		Handler:           mux,
		ReadHeaderTimeout: 5 * time.Second,
	}

	doneCh := make(chan error, 1)
	go func() {
		doneCh <- serveWithGracefulShutdown(srv, ln, stopCh, 3*time.Second)
	}()

	// 1. Устанавливаем простаивающее keep-alive соединение.
	idleTransport := &http.Transport{MaxIdleConnsPerHost: 1}
	idleClient := &http.Client{Transport: idleTransport}
	resp, err := idleClient.Get("http://" + addr + "/idle")
	if err != nil || resp.StatusCode != 200 {
		t.Fatalf("idle warmup failed: %v", err)
	}
	_, _ = io.Copy(io.Discard, resp.Body)
	resp.Body.Close()

	// 2. Запускаем запрос /self-restart, который шлёт сигнал остановки самому серверу.
	reqDone := make(chan string, 1)
	go func() {
		r, err := http.Get("http://" + addr + "/self-restart")
		if err != nil {
			reqDone <- "ERR:" + err.Error()
			return
		}
		b, _ := io.ReadAll(r.Body)
		r.Body.Close()
		reqDone <- string(b)
	}()

	<-inFlightEntered

	// 3. Ждём освобождения слушающего порта ЕЩЁ ДО завершения активного запроса!
	rebindOK := false
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		ln2, err := net.Listen("tcp", addr)
		if err == nil {
			ln2.Close()
			rebindOK = true
			break
		}
		time.Sleep(20 * time.Millisecond)
	}
	if !rebindOK {
		close(releaseInFlight)
		t.Fatal("listening port was not released immediately upon shutdown signal")
	}

	// 4. Отпускаем активный запрос: клиент должен получить полный ответ без дедлока.
	close(releaseInFlight)
	select {
	case got := <-reqDone:
		if got != "restart-ack" {
			t.Fatalf("in-flight self-restart request failed: %q", got)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("in-flight request timed out")
	}

	// 5. Сервер должен корректно завершиться без ошибки.
	select {
	case err := <-doneCh:
		if err != nil {
			t.Fatalf("graceful shutdown returned error: %v", err)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("server did not exit after in-flight request finished")
	}

	// 6. Убеждаемся, что простаивающее keep-alive соединение закрыто.
	ctx, cancel := context.WithTimeout(context.Background(), 500*time.Millisecond)
	defer cancel()
	reqAfter, _ := http.NewRequestWithContext(ctx, "GET", "http://"+addr+"/idle", nil)
	if _, err := idleClient.Do(reqAfter); err == nil {
		t.Fatal("idle keep-alive connection was not closed after shutdown")
	}
}
