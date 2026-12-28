package status

import (
	"bufio"
	"bytes"
	"encoding/json"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"

	"mihomo-speedtest/web-go/internal/run"
)

var fastGroupRe = regexp.MustCompile(`^[ \t]*path:[ \t]*[^ \t]*/?fast\.yaml[ \t]*$`)

func readRawJSONOrNull(path string) json.RawMessage {
	data, err := os.ReadFile(path)
	if err != nil {
		return json.RawMessage("null")
	}
	trimmed := bytes.TrimSpace(data)
	if len(trimmed) == 0 || !json.Valid(trimmed) {
		return json.RawMessage("null")
	}
	return json.RawMessage(trimmed)
}

func readLogPtr(path string) *string {
	data, err := os.ReadFile(path)
	if err != nil {
		return nil
	}
	s := string(data)
	return &s
}

func lockAlive(lockDir string, alive func(int) bool) bool {
	if alive == nil {
		alive = run.ProcessAlive
	}
	data, err := os.ReadFile(filepath.Join(lockDir, "pid"))
	if err != nil {
		return false
	}
	raw := strings.TrimSpace(string(data))
	if raw == "" {
		return false
	}
	for i := 0; i < len(raw); i++ {
		if raw[i] < '0' || raw[i] > '9' {
			return false
		}
	}
	pid, err := strconv.Atoi(raw)
	if err != nil || pid <= 0 {
		return false
	}
	return alive(pid)
}

type componentsResponse struct {
	Components json.RawMessage `json:"components"`
	Job        json.RawMessage `json:"job"`
	Log        *string         `json:"log"`
}

// ReadComponentsJSON воспроизводит cmd_status из web/stats_components.sh без запуска Shell.
func ReadComponentsJSON(runtimeDir, configEditLock string, alive func(int) bool) ([]byte, error) {
	comp := readRawJSONOrNull(filepath.Join(runtimeDir, "components.json"))
	jobRaw := readRawJSONOrNull(filepath.Join(runtimeDir, "components-job.json"))
	logPtr := readLogPtr(filepath.Join(runtimeDir, "components-job.log"))

	if len(jobRaw) > 0 && string(jobRaw) != "null" {
		var jobMap map[string]any
		if err := json.Unmarshal(jobRaw, &jobMap); err == nil {
			if st, ok := jobMap["state"].(string); ok && st == "running" {
				if !lockAlive(configEditLock, alive) {
					jobMap["state"] = "error"
					if jobMap["error"] == nil {
						jobMap["error"] = "задание прервано"
					}
					if patched, err := json.Marshal(jobMap); err == nil {
						jobRaw = patched
					}
				}
			}
		}
	}

	return json.Marshal(componentsResponse{
		Components: comp,
		Job:        jobRaw,
		Log:        logPtr,
	})
}

type configSchema struct {
	Applied   int  `json:"applied"`
	Available *int `json:"available"`
	Template  bool `json:"template"`
}

type updatesResponse struct {
	LastCheck    json.RawMessage `json:"last_check"`
	Job          json.RawMessage `json:"job"`
	Log          *string         `json:"log"`
	ConfigSchema configSchema    `json:"config_schema"`
}

func parsePositiveIntLine(s string) (int, bool) {
	s = strings.TrimSpace(s)
	if s == "" {
		return 0, false
	}
	for i := 0; i < len(s); i++ {
		if s[i] < '0' || s[i] > '9' {
			return 0, false
		}
	}
	n, err := strconv.Atoi(s)
	if err != nil {
		return 0, false
	}
	return n, true
}

func readConfigSchema(updateStateDir, configPath string) configSchema {
	cs := configSchema{Applied: 1}

	if data, err := os.ReadFile(filepath.Join(updateStateDir, "config-schema-version")); err == nil {
		first := strings.SplitN(string(data), "\n", 2)[0]
		if n, ok := parsePositiveIntLine(first); ok {
			cs.Applied = n
		}
	}

	if f, err := os.Open(filepath.Join(updateStateDir, "installed-manifest.txt")); err == nil {
		sc := bufio.NewScanner(f)
		for sc.Scan() {
			line := strings.TrimSpace(sc.Text())
			if strings.HasPrefix(line, "CONFIG_SCHEMA_VERSION=") {
				val := strings.TrimPrefix(line, "CONFIG_SCHEMA_VERSION=")
				if n, ok := parsePositiveIntLine(val); ok {
					cs.Available = &n
				}
				break
			}
		}
		_ = f.Close()
	}

	if f, err := os.Open(configPath); err == nil {
		sc := bufio.NewScanner(f)
		for sc.Scan() {
			if fastGroupRe.MatchString(sc.Text()) {
				cs.Template = true
				break
			}
		}
		_ = f.Close()
	}

	return cs
}

// ReadUpdatesJSON воспроизводит cmd_status из web/stats_update.sh без запуска Shell.
func ReadUpdatesJSON(runtimeDir, updateStateDir, configPath string) ([]byte, error) {
	return json.Marshal(updatesResponse{
		LastCheck:    readRawJSONOrNull(filepath.Join(runtimeDir, "last-check.json")),
		Job:          readRawJSONOrNull(filepath.Join(runtimeDir, "job.json")),
		Log:          readLogPtr(filepath.Join(runtimeDir, "job.log")),
		ConfigSchema: readConfigSchema(updateStateDir, configPath),
	})
}
