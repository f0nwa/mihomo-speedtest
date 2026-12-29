package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"os/signal"
	"path"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"time"

	"mihomo-speedtest/web-go/internal/auth"
	"mihomo-speedtest/web-go/internal/cgi"
	"mihomo-speedtest/web-go/internal/readapi"
	"mihomo-speedtest/web-go/internal/status"
)

const (
	authCookieName         = "mst_session"
	authBodyLimit          = 16 * 1024
	defaultReadTimeout     = 30 * time.Second
	defaultShutdownTimeout = 5 * time.Second
)

var staticFiles = map[string]string{
	"index.html":                     "stats_index.html",
	"style.css":                      "stats_style.css",
	"app.js":                         "stats_app.js",
	"app-core.js":                    "stats_app_core.js",
	"app-activity.js":                "stats_app_activity.js",
	"app-stats.js":                   "stats_app_stats.js",
	"app-settings.js":                "stats_app_settings.js",
	"app-updates.js":                 "stats_app_updates.js",
	"app-log.js":                     "stats_app_log.js",
	"app-config.js":                  "stats_app_config.js",
	"app-xkeen.js":                   "stats_app_xkeen.js",
	"app-components.js":              "stats_app_components.js",
	"app-files.js":                   "stats_app_files.js",
	"app-diag.js":                    "stats_app_diag.js",
	"app-monitoring.js":              "stats_app_monitoring.js",
	"app-constructor.js":             "stats_app_constructor.js",
	"app-constructor-model.js":       "stats_app_constructor_model.js",
	"app-constructor-modules.js":     "stats_app_constructor_modules.js",
	"app-constructor-modules-model.js": "stats_app_constructor_modules_model.js",
	"codemirror.js":                  "stats_codemirror.js",
	"codemirror.css":                 "stats_codemirror.css",
}

type cliOpts struct {
	BindAddr string
	Docroot  string
	Conf     string
}

type ServerConfig struct {
	Docroot          string
	AppDir           string
	AuthStateDir     string
	AuthRuntimeDir   string
	ProgressPath     string
	LockPath         string
	UpdateRuntimeDir string
	UpdateStateDir   string
	ConfigEditLock   string
	ConfigYAML       string
	ReadTimeout      time.Duration
	ShutdownTimeout  time.Duration
	SetupIterations  int
}

func parseArgs(argv []string) (cliOpts, error) {
	var opts cliOpts
	for i := 0; i < len(argv); {
		switch argv[i] {
		case "-p":
			if i+1 >= len(argv) {
				return opts, errors.New("missing -p value")
			}
			val := argv[i+1]
			if strings.Contains(val, ":") {
				opts.BindAddr = val
			} else {
				opts.BindAddr = "0.0.0.0:" + val
			}
			i += 2
		case "-h":
			if i+1 >= len(argv) {
				return opts, errors.New("missing -h value")
			}
			opts.Docroot = argv[i+1]
			i += 2
		case "-c":
			if i+1 >= len(argv) {
				return opts, errors.New("missing -c value")
			}
			opts.Conf = argv[i+1]
			i += 2
		case "-f":
			i++
		default:
			i++
		}
	}
	if opts.BindAddr == "" || opts.Docroot == "" {
		return opts, errors.New("usage: stats-httpd -p BIND:PORT -h DOCROOT [-c CONFFILE] [-f]")
	}
	return opts, nil
}

func envSeconds(key string, fallback time.Duration) time.Duration {
	raw := strings.TrimSpace(os.Getenv(key))
	if raw == "" {
		return fallback
	}
	n, err := strconv.Atoi(raw)
	if err != nil || n <= 0 {
		return fallback
	}
	return time.Duration(n) * time.Second
}

func configFromEnv(docroot string) ServerConfig {
	dir := os.Getenv("DIR")
	if dir == "" {
		dir = "/opt/etc/mihomo-speedtest"
	}
	appDir := os.Getenv("STATS_APP_DIR")
	if appDir == "" {
		appDir = dir
	}
	stateDir := os.Getenv("STATS_AUTH_STATE_DIR")
	if stateDir == "" {
		stateDir = filepath.Join(dir, ".stats-auth")
	}
	runtimeDir := os.Getenv("STATS_AUTH_RUNTIME_DIR")
	if runtimeDir == "" {
		runtimeDir = "/tmp/mihomo-speedtest-auth"
	}
	tmpRoot := os.Getenv("TMPROOT")
	if tmpRoot == "" {
		tmpRoot = "/tmp"
	}
	progressPath := os.Getenv("STATS_PROGRESS")
	if progressPath == "" {
		progressPath = filepath.Join(tmpRoot, "mihomo-speedtest-progress.json")
	}
	lockPath := os.Getenv("LOCK")
	if lockPath == "" {
		lockPath = filepath.Join(tmpRoot, "mst.lock")
	}
	updateRuntimeDir := os.Getenv("STATS_UPDATE_RUNTIME_DIR")
	if updateRuntimeDir == "" {
		updateRuntimeDir = "/tmp/mihomo-speedtest-update"
	}
	updateStateDir := os.Getenv("UPDATE_STATE_DIR")
	if updateStateDir == "" {
		updateStateDir = filepath.Join(dir, ".update")
	}
	configEditLock := os.Getenv("CONFIGEDIT_LOCK")
	if configEditLock == "" {
		configEditLock = filepath.Join(tmpRoot, "mst-configedit.lock")
	}
	mihomoDir := os.Getenv("MIHOMO_DIR")
	if mihomoDir == "" {
		mihomoDir = "/opt/etc/mihomo"
	}
	configYAML := os.Getenv("CONFIG")
	if configYAML == "" {
		configYAML = filepath.Join(mihomoDir, "config.yaml")
	}
	return ServerConfig{
		Docroot:          filepath.Clean(docroot),
		AppDir:           filepath.Clean(appDir),
		AuthStateDir:     stateDir,
		AuthRuntimeDir:   runtimeDir,
		ProgressPath:     progressPath,
		LockPath:         lockPath,
		UpdateRuntimeDir: updateRuntimeDir,
		UpdateStateDir:   updateStateDir,
		ConfigEditLock:   configEditLock,
		ConfigYAML:       configYAML,
		ReadTimeout:      envSeconds("STATS_HTTPD_READ_TIMEOUT", defaultReadTimeout),
		ShutdownTimeout:  envSeconds("STATS_HTTPD_SHUTDOWN_TIMEOUT", defaultShutdownTimeout),
	}
}

func guessContentType(p string) string {
	switch {
	case strings.HasSuffix(p, ".html"), strings.HasSuffix(p, ".htm"):
		return "text/html; charset=utf-8"
	case strings.HasSuffix(p, ".css"):
		return "text/css; charset=utf-8"
	case strings.HasSuffix(p, ".js"):
		return "application/javascript; charset=utf-8"
	case strings.HasSuffix(p, ".svg"):
		return "image/svg+xml"
	case strings.HasSuffix(p, ".json"):
		return "application/json; charset=utf-8"
	default:
		return "application/octet-stream"
	}
}

func normalizeRel(rawPath string) (string, bool) {
	if idx := strings.IndexByte(rawPath, '?'); idx >= 0 {
		rawPath = rawPath[:idx]
	}
	unq, err := url.PathUnescape(rawPath)
	if err != nil {
		return "", false
	}
	if strings.Contains(unq, "..") {
		return "", false
	}
	cleaned := path.Clean("/" + strings.ReplaceAll(unq, "\\", "/"))
	rel := strings.TrimPrefix(cleaned, "/")
	if rel == "." {
		rel = ""
	}
	return rel, true
}

func isPublicAsset(rel string) bool {
	if rel == "favicon.ico" {
		return true
	}
	_, ok := staticFiles[rel]
	return ok
}

func isMutatingMethod(method string) bool {
	switch method {
	case http.MethodPost, http.MethodPut, http.MethodPatch, http.MethodDelete:
		return true
	default:
		return false
	}
}

type appHandler struct {
	cfg     ServerConfig
	readAPI http.Handler
	cgi     *cgi.Runner
}

func NewHandler(cfg ServerConfig) http.Handler {
	h := &appHandler{
		cfg: cfg,
		cgi: cgi.NewRunner(cfg.AppDir, cgi.DefaultRoutes()),
	}
	h.readAPI = readapi.NewHandler(readapi.Config{
		StatsPath:    filepath.Join(cfg.Docroot, "stats.json"),
		ProgressPath: cfg.ProgressPath,
		LockPath:     cfg.LockPath,
	})
	return h
}

func (h *appHandler) writeSimple(w http.ResponseWriter, r *http.Request, status int, ctype string, body []byte, extra ...[2]string) {
	hdr := w.Header()
	hdr.Set("Content-Type", ctype)
	hdr.Set("Content-Length", strconv.Itoa(len(body)))
	hdr.Set("Cache-Control", "no-store")
	for _, kv := range extra {
		hdr.Add(kv[0], kv[1])
	}
	w.WriteHeader(status)
	if len(body) > 0 && r.Method != http.MethodHead {
		_, _ = w.Write(body)
	}
}

func (h *appHandler) writeJSON(w http.ResponseWriter, r *http.Request, status int, obj any, extra ...[2]string) {
	body, err := json.Marshal(obj)
	if err != nil {
		body = []byte(`{"error":"internal_error"}`)
		status = http.StatusInternalServerError
	}
	h.writeSimple(w, r, status, "application/json; charset=utf-8", body, extra...)
}

func (h *appHandler) redirect(w http.ResponseWriter, location string) {
	hdr := w.Header()
	hdr.Set("Location", location)
	hdr.Set("Content-Length", "0")
	hdr.Set("Cache-Control", "no-store")
	w.WriteHeader(http.StatusFound)
}

func (h *appHandler) authMode() (string, *auth.Credentials) {
	if creds := auth.LoadCredentials(h.cfg.AuthStateDir); creds != nil {
		return "login", creds
	}
	if auth.IsSetupPending(h.cfg.AuthStateDir) {
		return "setup", nil
	}
	return "uninitialized", nil
}

func (h *appHandler) sessionToken(r *http.Request) string {
	c, err := r.Cookie(authCookieName)
	if err != nil {
		return ""
	}
	return c.Value
}

func (h *appHandler) session(r *http.Request) *auth.Session {
	tok := h.sessionToken(r)
	if tok == "" {
		return nil
	}
	sess, err := auth.LoadSession(h.cfg.AuthRuntimeDir, tok, 0, true)
	if err != nil {
		return nil
	}
	return sess
}

func cookieHeader(token string, clear bool) string {
	v := fmt.Sprintf("%s=%s; Path=/; HttpOnly; SameSite=Strict", authCookieName, token)
	if clear {
		v += "; Max-Age=0"
	}
	return v
}

func clientIP(r *http.Request) string {
	host, _, err := net.SplitHostPort(r.RemoteAddr)
	if err == nil && host != "" {
		return host
	}
	if r.RemoteAddr != "" {
		return r.RemoteAddr
	}
	return "127.0.0.1"
}

func (h *appHandler) checkRateLimit(w http.ResponseWriter, r *http.Request, bucket string, limit int, window float64) bool {
	allowed, retry, err := auth.ConsumeRateLimit(h.cfg.AuthRuntimeDir, bucket, clientIP(r), limit, window, 0)
	if err != nil {
		h.writeJSON(w, r, http.StatusInternalServerError, map[string]string{"error": "rate_limit_error"})
		return false
	}
	if !allowed {
		h.writeJSON(w, r, http.StatusTooManyRequests, map[string]string{"error": "rate_limited"}, [2]string{"Retry-After", strconv.Itoa(retry)})
		return false
	}
	return true
}

func (h *appHandler) readJSONMap(w http.ResponseWriter, r *http.Request, limit int64) (map[string]any, bool) {
	if r.ContentLength > limit {
		h.writeJSON(w, r, http.StatusRequestEntityTooLarge, map[string]string{"error": "request_too_large"})
		return nil, false
	}
	data, err := io.ReadAll(io.LimitReader(r.Body, limit+1))
	if err != nil {
		h.writeJSON(w, r, http.StatusBadRequest, map[string]string{"error": "invalid_json"})
		return nil, false
	}
	if int64(len(data)) > limit {
		h.writeJSON(w, r, http.StatusRequestEntityTooLarge, map[string]string{"error": "request_too_large"})
		return nil, false
	}
	var out map[string]any
	if err := json.Unmarshal(data, &out); err != nil {
		h.writeJSON(w, r, http.StatusBadRequest, map[string]string{"error": "invalid_json"})
		return nil, false
	}
	if out == nil {
		h.writeJSON(w, r, http.StatusBadRequest, map[string]string{"error": "invalid_request"})
		return nil, false
	}
	return out, true
}

func (h *appHandler) handleAuthAPI(w http.ResponseWriter, r *http.Request, rel string) bool {
	if !strings.HasPrefix(rel, "api/auth/") {
		return false
	}
	mode, creds := h.authMode()
	var sess *auth.Session
	if mode == "login" {
		sess = h.session(r)
	}

	switch {
	case rel == "api/auth/status" && (r.Method == http.MethodGet || r.Method == http.MethodHead):
		if mode == "uninitialized" {
			h.writeJSON(w, r, http.StatusServiceUnavailable, map[string]string{
				"mode":  "uninitialized",
				"error": "auth_not_initialized",
			})
		} else if sess != nil {
			h.writeJSON(w, r, http.StatusOK, map[string]string{
				"mode":     "authenticated",
				"username": sess.Username,
				"csrf":     sess.CSRF,
			})
		} else {
			h.writeJSON(w, r, http.StatusOK, map[string]string{"mode": mode})
		}
		return true

	case rel == "api/auth/setup" && r.Method == http.MethodPost:
		if mode != "setup" {
			h.writeJSON(w, r, http.StatusConflict, map[string]string{"error": "setup_unavailable"})
			return true
		}
		if !h.checkRateLimit(w, r, "setup", 5, 600) {
			return true
		}
		body, ok := h.readJSONMap(w, r, authBodyLimit)
		if !ok {
			return true
		}
		code, ok1 := body["code"].(string)
		username, ok2 := body["username"].(string)
		password, ok3 := body["password"].(string)
		confirm, ok4 := body["password_confirm"].(string)
		if !(ok1 && ok2 && ok3 && ok4) {
			h.writeJSON(w, r, http.StatusBadRequest, map[string]string{"error": "invalid_request"})
			return true
		}
		if password != confirm {
			h.writeJSON(w, r, http.StatusBadRequest, map[string]string{"error": "password_mismatch"})
			return true
		}
		created, err := auth.CompleteSetupAndCreateSession(
			h.cfg.AuthStateDir, h.cfg.AuthRuntimeDir, code, username, password, h.cfg.SetupIterations,
		)
		if err != nil {
			h.writeJSON(w, r, http.StatusUnauthorized, map[string]string{"error": "invalid_setup"})
			return true
		}
		h.writeJSON(w, r, http.StatusOK, map[string]string{
			"mode":     "authenticated",
			"username": username,
			"csrf":     created.CSRF,
		}, [2]string{"Set-Cookie", cookieHeader(created.ID, false)})
		return true

	case rel == "api/auth/login" && r.Method == http.MethodPost:
		if mode != "login" || creds == nil {
			h.writeJSON(w, r, http.StatusConflict, map[string]string{"error": "login_unavailable"})
			return true
		}
		if !h.checkRateLimit(w, r, "login", 5, 300) {
			return true
		}
		body, ok := h.readJSONMap(w, r, authBodyLimit)
		if !ok {
			return true
		}
		username, _ := body["username"].(string)
		password, _ := body["password"].(string)
		created, err := auth.AuthenticateAndCreateSession(h.cfg.AuthStateDir, h.cfg.AuthRuntimeDir, username, password)
		if err != nil || created == nil {
			h.writeJSON(w, r, http.StatusUnauthorized, map[string]string{"error": "invalid_credentials"})
			return true
		}
		h.writeJSON(w, r, http.StatusOK, map[string]string{
			"mode":     "authenticated",
			"username": creds.Username,
			"csrf":     created.CSRF,
		}, [2]string{"Set-Cookie", cookieHeader(created.ID, false)})
		return true

	case rel == "api/auth/logout" && r.Method == http.MethodPost:
		if sess == nil {
			h.writeJSON(w, r, http.StatusUnauthorized, map[string]string{"error": "authentication_required"})
			return true
		}
		if !auth.VerifyCSRF(sess, r.Header.Get("X-CSRF-Token")) {
			h.writeJSON(w, r, http.StatusForbidden, map[string]string{"error": "invalid_csrf"})
			return true
		}
		_ = auth.DestroySession(h.cfg.AuthRuntimeDir, h.sessionToken(r))
		h.writeJSON(w, r, http.StatusOK, map[string]bool{"ok": true}, [2]string{"Set-Cookie", cookieHeader("", true)})
		return true

	default:
		h.writeJSON(w, r, http.StatusNotFound, map[string]string{"error": "not_found"})
		return true
	}
}

func (h *appHandler) authorize(w http.ResponseWriter, r *http.Request, rel string) bool {
	mode, _ := h.authMode()
	var sess *auth.Session
	if mode == "login" {
		sess = h.session(r)
	}
	isAPI := strings.HasPrefix(rel, "api/")
	isAsset := isPublicAsset(rel)
	isMut := isMutatingMethod(r.Method)

	if isAsset || rel == "setup" || rel == "login" {
		if isMut {
			if sess == nil {
				h.writeJSON(w, r, http.StatusUnauthorized, map[string]string{"error": "authentication_required"})
			} else if !auth.VerifyCSRF(sess, r.Header.Get("X-CSRF-Token")) {
				h.writeJSON(w, r, http.StatusForbidden, map[string]string{"error": "invalid_csrf"})
			} else {
				h.writeJSON(w, r, http.StatusMethodNotAllowed, map[string]string{"error": "method_not_allowed"})
			}
			return false
		}
		if sess != nil && (rel == "setup" || rel == "login") {
			h.redirect(w, "/")
			return false
		}
		if mode == "setup" && rel == "login" {
			h.redirect(w, "/setup")
			return false
		}
		if mode == "login" && rel == "setup" {
			h.redirect(w, "/login")
			return false
		}
		return true
	}

	if mode == "uninitialized" {
		if isAPI {
			h.writeJSON(w, r, http.StatusServiceUnavailable, map[string]string{"error": "auth_not_initialized"})
		} else {
			h.writeSimple(w, r, http.StatusServiceUnavailable, "text/plain; charset=utf-8",
				[]byte("Authorization is not initialized. Run stats_auth.sh reset.\n"))
		}
		return false
	}
	if sess == nil {
		if isAPI {
			h.writeJSON(w, r, http.StatusUnauthorized, map[string]string{"error": "authentication_required"})
		} else if mode == "setup" {
			h.redirect(w, "/setup")
		} else {
			h.redirect(w, "/login")
		}
		return false
	}
	if isMut && !auth.VerifyCSRF(sess, r.Header.Get("X-CSRF-Token")) {
		h.writeJSON(w, r, http.StatusForbidden, map[string]string{"error": "invalid_csrf"})
		return false
	}
	return true
}

func (h *appHandler) serveFile(w http.ResponseWriter, r *http.Request, fullPath string) {
	data, err := os.ReadFile(fullPath)
	if err != nil {
		h.writeSimple(w, r, http.StatusInternalServerError, "text/plain; charset=utf-8", []byte("500 internal error\n"))
		return
	}
	h.writeSimple(w, r, http.StatusOK, guessContentType(fullPath), data)
}

func (h *appHandler) serveIndex(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet && r.Method != http.MethodHead {
		h.writeSimple(w, r, http.StatusNotFound, "text/plain; charset=utf-8", []byte("404 not found\n"))
		return
	}
	indexPath := filepath.Join(h.cfg.AppDir, staticFiles["index.html"])
	if _, err := os.Stat(indexPath); err != nil {
		h.writeSimple(w, r, http.StatusNotFound, "text/plain; charset=utf-8", []byte("404 not found\n"))
		return
	}
	h.serveFile(w, r, indexPath)
}

func (h *appHandler) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if strings.Contains(r.RequestURI, "..") {
		h.writeSimple(w, r, http.StatusForbidden, "text/plain; charset=utf-8", []byte("403 forbidden\n"))
		return
	}
	rel, ok := normalizeRel(r.URL.Path)
	if !ok {
		h.writeSimple(w, r, http.StatusForbidden, "text/plain; charset=utf-8", []byte("403 forbidden\n"))
		return
	}

	if h.handleAuthAPI(w, r, rel) {
		return
	}
	if !h.authorize(w, r, rel) {
		return
	}

	if rel == "api/stats" || rel == "api/progress" || (rel == "api/run" && (r.Method == http.MethodGet || r.Method == http.MethodHead)) {
		h.readAPI.ServeHTTP(w, r)
		return
	}

	if rel == "api/components/status" && (r.Method == http.MethodGet || r.Method == http.MethodHead) {
		body, err := status.ReadComponentsJSON(h.cfg.UpdateRuntimeDir, h.cfg.ConfigEditLock, nil)
		if err != nil {
			h.writeJSON(w, r, http.StatusInternalServerError, map[string]string{"error": "status_failed"})
			return
		}
		h.writeSimple(w, r, http.StatusOK, "application/json; charset=utf-8", body)
		return
	}

	if rel == "api/updates/status" && (r.Method == http.MethodGet || r.Method == http.MethodHead) {
		body, err := status.ReadUpdatesJSON(h.cfg.UpdateRuntimeDir, h.cfg.UpdateStateDir, h.cfg.ConfigYAML)
		if err != nil {
			h.writeJSON(w, r, http.StatusInternalServerError, map[string]string{"error": "status_failed"})
			return
		}
		h.writeSimple(w, r, http.StatusOK, "application/json; charset=utf-8", body)
		return
	}

	if h.cgi.HasRoute(rel) {
		h.cgi.ServeRoute(w, r, rel)
		return
	}

	if rel == "api" || strings.HasPrefix(rel, "api/") {
		h.writeJSON(w, r, http.StatusNotImplemented, map[string]string{
			"error": "not_implemented",
			"path":  "/" + rel,
		})
		return
	}

	if rel == "cgi-bin" || strings.HasPrefix(rel, "cgi-bin/") {
		h.writeSimple(w, r, http.StatusNotFound, "text/plain; charset=utf-8", []byte("404 not found\n"))
		return
	}

	if filename, exists := staticFiles[rel]; exists && (r.Method == http.MethodGet || r.Method == http.MethodHead) {
		full := filepath.Join(h.cfg.AppDir, filename)
		if info, err := os.Stat(full); err == nil && !info.IsDir() {
			h.serveFile(w, r, full)
			return
		}
	}

	h.serveIndex(w, r)
}

// serveWithGracefulShutdown запускает сервер и при сигнале в stopCh немедленно
// закрывает слушающий сокет и простаивающие соединения, давая активным ответам
// завершиться за shutdownTimeout без взаимной блокировки при self-restart.
func serveWithGracefulShutdown(srv *http.Server, ln net.Listener, stopCh <-chan struct{}, shutdownTimeout time.Duration) error {
	shutdownDone := make(chan error, 1)
	go func() {
		<-stopCh
		ctx, cancel := context.WithTimeout(context.Background(), shutdownTimeout)
		defer cancel()
		shutdownDone <- srv.Shutdown(ctx)
	}()

	err := srv.Serve(ln)
	if err != nil && !errors.Is(err, http.ErrServerClosed) {
		return err
	}
	return <-shutdownDone
}

func main() {
	opts, err := parseArgs(os.Args[1:])
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(2)
	}
	cfg := configFromEnv(opts.Docroot)
	ln, err := net.Listen("tcp", opts.BindAddr)
	if err != nil {
		fmt.Fprintf(os.Stderr, "listen %s: %v\n", opts.BindAddr, err)
		os.Exit(1)
	}

	srv := &http.Server{
		Handler:           NewHandler(cfg),
		ReadHeaderTimeout: cfg.ReadTimeout,
		ReadTimeout:       cfg.ReadTimeout,
		IdleTimeout:       cfg.ReadTimeout,
	}

	sigCh := make(chan os.Signal, 2)
	signal.Notify(sigCh, syscall.SIGTERM, syscall.SIGINT)
	stopCh := make(chan struct{})
	go func() {
		<-sigCh
		close(stopCh)
	}()

	if err := serveWithGracefulShutdown(srv, ln, stopCh, cfg.ShutdownTimeout); err != nil {
		fmt.Fprintf(os.Stderr, "shutdown: %v\n", err)
		os.Exit(1)
	}
}
