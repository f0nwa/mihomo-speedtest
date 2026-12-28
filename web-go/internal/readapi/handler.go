package readapi

import (
	"encoding/json"
	"errors"
	"io/fs"
	"net/http"
	"os"
	"strconv"
	"strings"

	"mihomo-speedtest/web-go/internal/run"
)

const (
	contentTypeJSON = "application/json; charset=utf-8"
	cacheNoStore    = "no-store"
)

var (
	emptyJSONObject     = []byte("{}")
	errUnauthorizedBody = []byte(`{"error":"authentication_required"}`)
	errMethodNotAllowed = []byte(`{"error":"method_not_allowed"}`)
	errNotFoundBody     = []byte(`{"error":"not_found"}`)
	errForbiddenBody    = []byte(`{"error":"forbidden"}`)
	errReadFailedBody   = []byte(`{"error":"read_failed"}`)
)

// Config задаёт пути к синтетическим или рабочим файлам чтения.
type Config struct {
	StatsPath    string
	ProgressPath string
	LockPath     string
	Alive        func(int) bool
	Authorize    func(*http.Request) bool
}

// NewHandler возвращает изолированный обработчик чтения для /api/stats, /api/progress и /api/run.
func NewHandler(cfg Config) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.Contains(r.URL.Path, "..") {
			writeJSON(w, r.Method, http.StatusForbidden, errForbiddenBody, "")
			return
		}
		if cfg.Authorize != nil && !cfg.Authorize(r) {
			writeJSON(w, r.Method, http.StatusUnauthorized, errUnauthorizedBody, "")
			return
		}

		switch r.URL.Path {
		case "/api/stats", "/api/progress", "/api/run":
		default:
			writeJSON(w, r.Method, http.StatusNotFound, errNotFoundBody, "")
			return
		}

		if r.Method != http.MethodGet && r.Method != http.MethodHead {
			writeJSON(w, r.Method, http.StatusMethodNotAllowed, errMethodNotAllowed, "GET, HEAD")
			return
		}

		switch r.URL.Path {
		case "/api/stats":
			serveJSONFile(w, r.Method, cfg.StatsPath)
		case "/api/progress":
			serveJSONFile(w, r.Method, cfg.ProgressPath)
		case "/api/run":
			st := run.Read(cfg.LockPath, cfg.Alive)
			data, err := json.Marshal(st)
			if err != nil {
				writeJSON(w, r.Method, http.StatusInternalServerError, errReadFailedBody, "")
				return
			}
			writeJSON(w, r.Method, http.StatusOK, data, "")
		}
	})
}

func serveJSONFile(w http.ResponseWriter, method, path string) {
	if path == "" {
		writeJSON(w, method, http.StatusOK, emptyJSONObject, "")
		return
	}
	data, err := os.ReadFile(path)
	if err != nil {
		if errors.Is(err, fs.ErrNotExist) {
			writeJSON(w, method, http.StatusOK, emptyJSONObject, "")
			return
		}
		writeJSON(w, method, http.StatusInternalServerError, errReadFailedBody, "")
		return
	}
	writeJSON(w, method, http.StatusOK, data, "")
}

func writeJSON(w http.ResponseWriter, method string, status int, body []byte, allow string) {
	hdr := w.Header()
	hdr.Set("Content-Type", contentTypeJSON)
	hdr.Set("Cache-Control", cacheNoStore)
	hdr.Set("Content-Length", strconv.Itoa(len(body)))
	if allow != "" {
		hdr.Set("Allow", allow)
	}
	w.WriteHeader(status)
	if method != http.MethodHead && len(body) > 0 {
		_, _ = w.Write(body)
	}
}
