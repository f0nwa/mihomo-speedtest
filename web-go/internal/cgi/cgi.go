package cgi

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"time"
)

const (
	ScriptBodyLimit   = 4 * 1024 * 1024
	DefaultCGITimeout = 30 * time.Second
	ServerSoftware    = "stats-httpd/1"
)

// Route описывает разрешённый CGI-маршрут из API_ROUTES web/stats_httpd.py.
type Route struct {
	Script  string
	Env     map[string]string
	Timeout time.Duration
}

// DefaultRoutes возвращает полную таблицу из 49 известных CGI-маршрутов.
func DefaultRoutes() map[string]Route {
	s := func(sec int) time.Duration { return time.Duration(sec) * time.Second }
	return map[string]Route{
		"api/run":                    {Script: "stats_run.sh"},
		"api/settings":               {Script: "stats_cgi.sh", Env: map[string]string{"API_JSON": "1"}},
		"api/local-dns":              {Script: "stats_local_dns.sh", Env: map[string]string{"MST_LOCAL_DNS_TARGET": "speedtest"}},
		"api/mihomo-local-dns":       {Script: "stats_local_dns.sh", Env: map[string]string{"MST_LOCAL_DNS_TARGET": "mihomo"}},
		"api/updates/check":          {Script: "stats_update.sh", Env: map[string]string{"MST_UPDATE_ACTION": "check"}, Timeout: s(120)},
		"api/updates/status":         {Script: "stats_update.sh", Env: map[string]string{"MST_UPDATE_ACTION": "status"}},
		"api/updates/prepare":        {Script: "stats_update.sh", Env: map[string]string{"MST_UPDATE_ACTION": "prepare"}},
		"api/updates/apply":          {Script: "stats_update.sh", Env: map[string]string{"MST_UPDATE_ACTION": "apply"}},
		"api/updates/discard":        {Script: "stats_update.sh", Env: map[string]string{"MST_UPDATE_ACTION": "discard"}},
		"api/components/check":       {Script: "stats_components.sh", Env: map[string]string{"MST_COMPONENTS_ACTION": "check"}, Timeout: s(90)},
		"api/components/status":      {Script: "stats_components.sh", Env: map[string]string{"MST_COMPONENTS_ACTION": "status"}},
		"api/components/apply":       {Script: "stats_components.sh", Env: map[string]string{"MST_COMPONENTS_ACTION": "apply"}},
		"api/config":                 {Script: "stats_config.sh", Env: map[string]string{"MST_CONFIG_ACTION": "read"}},
		"api/config/backups":         {Script: "stats_config.sh", Env: map[string]string{"MST_CONFIG_ACTION": "backups"}},
		"api/config/backup":          {Script: "stats_config.sh", Env: map[string]string{"MST_CONFIG_ACTION": "backup"}},
		"api/config/check":           {Script: "stats_config.sh", Env: map[string]string{"MST_CONFIG_ACTION": "check"}},
		"api/config/repair":          {Script: "stats_config.sh", Env: map[string]string{"MST_CONFIG_ACTION": "repair"}, Timeout: s(60)},
		"api/config/import-wg":       {Script: "stats_config.sh", Env: map[string]string{"MST_CONFIG_ACTION": "import-wg"}, Timeout: s(60)},
		"api/config/save":            {Script: "stats_config.sh", Env: map[string]string{"MST_CONFIG_ACTION": "save"}, Timeout: s(150)},
		"api/config/restore":         {Script: "stats_config.sh", Env: map[string]string{"MST_CONFIG_ACTION": "restore"}, Timeout: s(150)},
		"api/config/restore-working": {Script: "stats_config.sh", Env: map[string]string{"MST_CONFIG_ACTION": "restore-working"}, Timeout: s(300)},
		"api/config/log":             {Script: "stats_config.sh", Env: map[string]string{"MST_CONFIG_ACTION": "log"}},
		"api/constructor":            {Script: "stats_constructor.sh", Env: map[string]string{"MST_CONSTRUCTOR_ACTION": "read"}, Timeout: s(60)},
		"api/constructor/catalog":    {Script: "stats_constructor.sh", Env: map[string]string{"MST_CONSTRUCTOR_ACTION": "catalog"}},
		"api/constructor/icons":      {Script: "stats_constructor.sh", Env: map[string]string{"MST_CONSTRUCTOR_ACTION": "icons"}},
		"api/constructor/wgconf":     {Script: "stats_constructor.sh", Env: map[string]string{"MST_CONSTRUCTOR_ACTION": "wgconf"}},
		"api/constructor/detect-ua":  {Script: "stats_constructor.sh", Env: map[string]string{"MST_CONSTRUCTOR_ACTION": "detect-ua"}, Timeout: s(200)},
		"api/constructor/probe-nodes": {Script: "stats_constructor.sh", Env: map[string]string{"MST_CONSTRUCTOR_ACTION": "probe-nodes"}, Timeout: s(120)},
		"api/constructor/device":     {Script: "stats_constructor.sh", Env: map[string]string{"MST_CONSTRUCTOR_ACTION": "device"}, Timeout: s(180)},
		"api/constructor/preview":    {Script: "stats_constructor.sh", Env: map[string]string{"MST_CONSTRUCTOR_ACTION": "preview"}, Timeout: s(60)},
		"api/constructor/apply":      {Script: "stats_constructor.sh", Env: map[string]string{"MST_CONSTRUCTOR_ACTION": "apply"}, Timeout: s(180)},
		"api/constructor/reset-preview": {Script: "stats_constructor.sh", Env: map[string]string{"MST_CONSTRUCTOR_ACTION": "reset-preview"}, Timeout: s(60)},
		"api/constructor/reset":      {Script: "stats_constructor.sh", Env: map[string]string{"MST_CONSTRUCTOR_ACTION": "reset"}, Timeout: s(180)},
		"api/xkeen/run":              {Script: "stats_xkeen.sh", Env: map[string]string{"MST_XKEEN_ACTION": "run"}},
		"api/xkeen/run-log":          {Script: "stats_xkeen.sh", Env: map[string]string{"MST_XKEEN_ACTION": "run-log"}},
		"api/xkeen/input":            {Script: "stats_xkeen.sh", Env: map[string]string{"MST_XKEEN_ACTION": "input"}},
		"api/xkeen/cancel":           {Script: "stats_xkeen.sh", Env: map[string]string{"MST_XKEEN_ACTION": "cancel"}},
		"api/xkeen":                  {Script: "stats_xkeen.sh", Env: map[string]string{"MST_XKEEN_ACTION": "read"}},
		"api/xkeen/save":             {Script: "stats_xkeen.sh", Env: map[string]string{"MST_XKEEN_ACTION": "save"}, Timeout: s(150)},
		"api/xkeen/backups":          {Script: "stats_xkeen.sh", Env: map[string]string{"MST_XKEEN_ACTION": "backups"}},
		"api/xkeen/restore":          {Script: "stats_xkeen.sh", Env: map[string]string{"MST_XKEEN_ACTION": "restore"}, Timeout: s(150)},
		"api/xkeen/log":              {Script: "stats_xkeen.sh", Env: map[string]string{"MST_XKEEN_ACTION": "log"}},
		"api/diag":                   {Script: "stats_diag.sh", Env: map[string]string{"MST_DIAG_ACTION": "status"}},
		"api/diag/start":             {Script: "stats_diag.sh", Env: map[string]string{"MST_DIAG_ACTION": "start"}},
		"api/diag/cancel":            {Script: "stats_diag.sh", Env: map[string]string{"MST_DIAG_ACTION": "cancel"}},
		"api/diag/check":             {Script: "stats_diag.sh", Env: map[string]string{"MST_DIAG_ACTION": "check"}},
		"api/diag/one":               {Script: "stats_diag.sh", Env: map[string]string{"MST_DIAG_ACTION": "one"}},
		"api/diag/domains":           {Script: "stats_diag.sh", Env: map[string]string{"MST_DIAG_ACTION": "domains"}},
		"api/diag/domains/save":      {Script: "stats_diag.sh", Env: map[string]string{"MST_DIAG_ACTION": "domains-save"}},
	}
}

// Runner запускает только разрешённые CGI-скрипты из AppDir.
type Runner struct {
	AppDir string
	Routes map[string]Route
}

func NewRunner(appDir string, routes map[string]Route) *Runner {
	if routes == nil {
		routes = DefaultRoutes()
	}
	return &Runner{AppDir: appDir, Routes: routes}
}

func (rn *Runner) HasRoute(rel string) bool {
	_, ok := rn.Routes[rel]
	return ok
}

func writeJSONError(w http.ResponseWriter, status int, payload map[string]string) {
	body, _ := json.Marshal(payload)
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("Content-Length", strconv.Itoa(len(body)))
	w.WriteHeader(status)
	_, _ = w.Write(body)
}

func remoteIP(addr string) string {
	host, _, err := net.SplitHostPort(addr)
	if err == nil && host != "" {
		return host
	}
	return addr
}

func (rn *Runner) ServeRoute(w http.ResponseWriter, r *http.Request, rel string) {
	route, ok := rn.Routes[rel]
	if !ok {
		writeJSONError(w, http.StatusNotImplemented, map[string]string{
			"error": "not_implemented",
			"path":  "/" + rel,
		})
		return
	}

	scriptPath := filepath.Join(rn.AppDir, route.Script)
	if info, err := os.Stat(scriptPath); err != nil || info.IsDir() {
		writeJSONError(w, http.StatusServiceUnavailable, map[string]string{
			"error":  "script_missing",
			"script": route.Script,
		})
		return
	}

	if r.ContentLength > ScriptBodyLimit {
		writeJSONError(w, http.StatusRequestEntityTooLarge, map[string]string{"error": "request_too_large"})
		return
	}
	body, err := io.ReadAll(io.LimitReader(r.Body, ScriptBodyLimit+1))
	if err != nil {
		http.Error(w, fmt.Sprintf("Request timeout: %v", err), http.StatusRequestTimeout)
		return
	}
	if len(body) > ScriptBodyLimit {
		writeJSONError(w, http.StatusRequestEntityTooLarge, map[string]string{"error": "request_too_large"})
		return
	}

	timeout := route.Timeout
	if timeout <= 0 {
		timeout = DefaultCGITimeout
	}
	ctx, cancel := context.WithTimeout(r.Context(), timeout)
	defer cancel()

	cmd := exec.CommandContext(ctx, scriptPath)
	cmd.Dir = rn.AppDir
	cmd.Stdin = bytes.NewReader(body)

	env := append(os.Environ(),
		"REQUEST_METHOD="+r.Method,
		"CONTENT_LENGTH="+strconv.Itoa(len(body)),
		"CONTENT_TYPE="+r.Header.Get("Content-Type"),
		"QUERY_STRING="+r.URL.RawQuery,
		"SCRIPT_NAME="+r.URL.Path,
		"SERVER_SOFTWARE="+ServerSoftware,
		"REMOTE_ADDR="+remoteIP(r.RemoteAddr),
	)
	for k, v := range route.Env {
		env = append(env, k+"="+v)
	}
	cmd.Env = env

	var stdout, stderr bytes.Buffer
	cmd.Stdout = &stdout
	cmd.Stderr = &stderr

	runErr := cmd.Run()
	if ctx.Err() != nil {
		w.Header().Set("Content-Type", "text/plain; charset=utf-8")
		w.WriteHeader(http.StatusInternalServerError)
		_, _ = fmt.Fprintf(w, "CGI error: %v\n", ctx.Err())
		return
	}

	out := stdout.Bytes()
	if runErr != nil && len(out) == 0 {
		w.Header().Set("Content-Type", "text/plain; charset=utf-8")
		w.WriteHeader(http.StatusInternalServerError)
		_, _ = fmt.Fprintf(w, "CGI error: %v\n", runErr)
		return
	}

	head, cgiBody := splitCGIOutput(out)
	status := http.StatusOK
	for _, rawLine := range strings.Split(string(head), "\n") {
		line := strings.TrimSpace(rawLine)
		if line == "" {
			continue
		}
		name, val, found := strings.Cut(line, ":")
		if !found {
			continue
		}
		name = strings.TrimSpace(name)
		val = strings.TrimSpace(val)
		if strings.EqualFold(name, "Status") {
			fields := strings.Fields(val)
			if len(fields) > 0 {
				if parsed, err := strconv.Atoi(fields[0]); err == nil && parsed >= 100 && parsed <= 599 {
					status = parsed
				}
			}
		} else {
			w.Header().Add(name, val)
		}
	}

	w.Header().Set("Content-Length", strconv.Itoa(len(cgiBody)))
	w.WriteHeader(status)
	if r.Method != http.MethodHead && len(cgiBody) > 0 {
		_, _ = w.Write(cgiBody)
	}
}

func splitCGIOutput(out []byte) (head, body []byte) {
	iCRLF := bytes.Index(out, []byte("\r\n\r\n"))
	iLF := bytes.Index(out, []byte("\n\n"))
	if iCRLF >= 0 && (iLF < 0 || iCRLF < iLF) {
		return out[:iCRLF], out[iCRLF+4:]
	}
	if iLF >= 0 {
		return out[:iLF], out[iLF+2:]
	}
	return nil, out
}
