package cgi

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func writeExecScript(t *testing.T, dir, name, body string) string {
	t.Helper()
	p := filepath.Join(dir, name)
	if err := os.WriteFile(p, []byte(body), 0o755); err != nil {
		t.Fatal(err)
	}
	return p
}

func TestRoutesInventoryMatchesExpectedCountAndEnv(t *testing.T) {
	routes := DefaultRoutes()
	if len(routes) != 49 {
		t.Fatalf("expected 49 API_ROUTES, got %d", len(routes))
	}
	if r, ok := routes["api/updates/status"]; !ok || r.Script != "stats_update.sh" || r.Env["MST_UPDATE_ACTION"] != "status" {
		t.Fatalf("unexpected api/updates/status route: %+v ok=%v", r, ok)
	}
	if r, ok := routes["api/run"]; !ok || r.Script != "stats_run.sh" {
		t.Fatalf("unexpected api/run route: %+v ok=%v", r, ok)
	}
	if r, ok := routes["api/config/restore-working"]; !ok || r.Timeout != 300*time.Second {
		t.Fatalf("unexpected api/config/restore-working timeout: %+v", r)
	}
}

func TestCGIStatusHeadersMethodAndBody(t *testing.T) {
	dir := t.TempDir()
	writeExecScript(t, dir, "stats_run.sh", `#!/bin/sh
body=$(cat)
printf 'Status: 409 Conflict\r\n'
printf 'Content-Type: application/json; charset=utf-8\r\n'
printf 'X-Test-Action: %s\r\n\r\n' "${TEST_ENV:-}"
printf '{"method":"%s","query":"%s","body":"%s"}\n' "$REQUEST_METHOD" "$QUERY_STRING" "$body"
`)

	runner := NewRunner(dir, map[string]Route{
		"api/run": {Script: "stats_run.sh", Env: map[string]string{"TEST_ENV": "run-ok"}, Timeout: 5 * time.Second},
	})

	rec := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodPost, "/api/run?force=1", strings.NewReader("payload=yes"))
	req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	runner.ServeRoute(rec, req, "api/run")

	if rec.Code != 409 {
		t.Fatalf("got status %d, want 409; body=%s", rec.Code, rec.Body.String())
	}
	if rec.Header().Get("X-Test-Action") != "run-ok" {
		t.Fatalf("missing custom header: %q", rec.Header().Get("X-Test-Action"))
	}
	var got map[string]string
	if err := json.Unmarshal(rec.Body.Bytes(), &got); err != nil {
		t.Fatalf("bad json %q: %v", rec.Body.String(), err)
	}
	if got["method"] != "POST" || got["query"] != "force=1" || got["body"] != "payload=yes" {
		t.Fatalf("unexpected cgi response: %+v", got)
	}

	// HEAD возвращает те же заголовки и Content-Length, но пустое тело.
	recHead := httptest.NewRecorder()
	reqHead := httptest.NewRequest(http.MethodHead, "/api/run?force=1", nil)
	runner.ServeRoute(recHead, reqHead, "api/run")
	if recHead.Code != 409 || recHead.Body.Len() != 0 {
		t.Fatalf("HEAD failed: code=%d bodyLen=%d", recHead.Code, recHead.Body.Len())
	}
}

func TestCGITimeoutCancelCrashMissingAndBodyLimit(t *testing.T) {
	dir := t.TempDir()
	writeExecScript(t, dir, "slow.sh", "#!/bin/sh\nsleep 5\nprintf 'Content-Type: text/plain\\n\\nok'\n")
	writeExecScript(t, dir, "crash.sh", "#!/bin/sh\nexit 7\n")
	writeExecScript(t, dir, "echo.sh", "#!/bin/sh\nprintf 'Content-Type: text/plain\\n\\nok'\n")

	runner := NewRunner(dir, map[string]Route{
		"api/slow":    {Script: "slow.sh", Timeout: 150 * time.Millisecond},
		"api/crash":   {Script: "crash.sh", Timeout: 5 * time.Second},
		"api/missing": {Script: "nope.sh", Timeout: 5 * time.Second},
		"api/echo":    {Script: "echo.sh", Timeout: 5 * time.Second},
	})

	// 1. Таймаут потомка -> 500.
	rec := httptest.NewRecorder()
	runner.ServeRoute(rec, httptest.NewRequest(http.MethodGet, "/api/slow", nil), "api/slow")
	if rec.Code != http.StatusInternalServerError {
		t.Fatalf("timeout: got %d, want 500", rec.Code)
	}

	// 2. Отмена контекста клиента -> 500.
	ctx, cancel := context.WithCancel(context.Background())
	req := httptest.NewRequest(http.MethodGet, "/api/slow", nil).WithContext(ctx)
	go func() {
		time.Sleep(40 * time.Millisecond)
		cancel()
	}()
	rec = httptest.NewRecorder()
	runner.ServeRoute(rec, req, "api/slow")
	if rec.Code != http.StatusInternalServerError {
		t.Fatalf("cancelled: got %d, want 500", rec.Code)
	}

	// 3. Падение потомка с пустым stdout -> 500.
	rec = httptest.NewRecorder()
	runner.ServeRoute(rec, httptest.NewRequest(http.MethodGet, "/api/crash", nil), "api/crash")
	if rec.Code != http.StatusInternalServerError {
		t.Fatalf("crash: got %d, want 500", rec.Code)
	}

	// 4. Отсутствующий скрипт -> 503 script_missing.
	rec = httptest.NewRecorder()
	runner.ServeRoute(rec, httptest.NewRequest(http.MethodGet, "/api/missing", nil), "api/missing")
	if rec.Code != http.StatusServiceUnavailable || !strings.Contains(rec.Body.String(), "script_missing") {
		t.Fatalf("missing script: got %d %s", rec.Code, rec.Body.String())
	}

	// 5. Превышение лимита тела 4 МиБ -> 413 request_too_large.
	tooBig := bytes.Repeat([]byte("a"), ScriptBodyLimit+16)
	rec = httptest.NewRecorder()
	runner.ServeRoute(rec, httptest.NewRequest(http.MethodPost, "/api/echo", bytes.NewReader(tooBig)), "api/echo")
	if rec.Code != http.StatusRequestEntityTooLarge {
		t.Fatalf("oversized body: got %d, want 413", rec.Code)
	}
}

func TestUpdatesStatusDoesNotTriggerCheck(t *testing.T) {
	dir := t.TempDir()
	marker := filepath.Join(dir, "check-triggered")
	writeExecScript(t, dir, "stats_update.sh", `#!/bin/sh
if [ "${MST_UPDATE_ACTION:-}" = "check" ]; then
  : > "`+marker+`"
fi
printf 'Content-Type: application/json; charset=utf-8\n\n'
printf '{"action":"%s","method":"%s"}\n' "${MST_UPDATE_ACTION:-}" "${REQUEST_METHOD:-}"
`)
	runner := NewRunner(dir, DefaultRoutes())
	rec := httptest.NewRecorder()
	runner.ServeRoute(rec, httptest.NewRequest(http.MethodGet, "/api/updates/status", nil), "api/updates/status")
	if rec.Code != 200 || !strings.Contains(rec.Body.String(), `"action":"status"`) {
		t.Fatalf("unexpected updates/status response: %d %s", rec.Code, rec.Body.String())
	}
	if _, err := os.Stat(marker); !os.IsNotExist(err) {
		t.Fatal("GET /api/updates/status must not trigger update check")
	}
}
