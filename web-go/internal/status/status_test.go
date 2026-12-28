package status

import (
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
)

func TestReadComponentsEmptyDoneInterruptedAndAlive(t *testing.T) {
	dir := t.TempDir()
	rt := filepath.Join(dir, "update-rt")
	lock := filepath.Join(dir, "configedit.lock")
	if err := os.MkdirAll(rt, 0o700); err != nil {
		t.Fatal(err)
	}

	// 1. Нет файлов -> все поля null.
	raw, err := ReadComponentsJSON(rt, lock, func(int) bool { return false })
	if err != nil {
		t.Fatal(err)
	}
	var m map[string]any
	if err := json.Unmarshal(raw, &m); err != nil {
		t.Fatal(err)
	}
	if m["components"] != nil || m["job"] != nil || m["log"] != nil {
		t.Fatalf("expected all nulls, got %s", raw)
	}

	// 2. Заполненные файлы с state=done.
	_ = os.WriteFile(filepath.Join(rt, "components.json"), []byte(`{"schema_version":1,"items":{}}`), 0o600)
	_ = os.WriteFile(filepath.Join(rt, "components-job.json"), []byte(`{"name":"mihomo","state":"done","error":null}`), 0o600)
	_ = os.WriteFile(filepath.Join(rt, "components-job.log"), []byte("line1\nline2\n"), 0o600)

	raw, err = ReadComponentsJSON(rt, lock, func(int) bool { return false })
	if err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal(raw, &m); err != nil {
		t.Fatal(err)
	}
	if m["log"] != "line1\nline2\n" {
		t.Fatalf("unexpected log: %#v", m["log"])
	}
	job := m["job"].(map[string]any)
	if job["state"] != "done" || job["error"] != nil {
		t.Fatalf("unexpected done job: %#v", job)
	}

	// 3. Прерванное задание (state=running без живого замка) -> state=error, error="задание прервано".
	_ = os.WriteFile(filepath.Join(rt, "components-job.json"), []byte(`{"name":"mihomo","state":"running","error":null}`), 0o600)
	raw, err = ReadComponentsJSON(rt, lock, func(int) bool { return false })
	if err != nil {
		t.Fatal(err)
	}
	_ = json.Unmarshal(raw, &m)
	job = m["job"].(map[string]any)
	if job["state"] != "error" || job["error"] != "задание прервано" {
		t.Fatalf("expected interrupted job error, got %#v", job)
	}

	// 4. Живой замок сохраняет state=running.
	_ = os.MkdirAll(lock, 0o700)
	_ = os.WriteFile(filepath.Join(lock, "pid"), []byte("777\n"), 0o600)
	raw, err = ReadComponentsJSON(rt, lock, func(pid int) bool { return pid == 777 })
	if err != nil {
		t.Fatal(err)
	}
	_ = json.Unmarshal(raw, &m)
	job = m["job"].(map[string]any)
	if job["state"] != "running" || job["error"] != nil {
		t.Fatalf("expected running job with alive lock, got %#v", job)
	}
}

func TestReadUpdatesEmptyAndFull(t *testing.T) {
	dir := t.TempDir()
	rt := filepath.Join(dir, "update-rt")
	state := filepath.Join(dir, "update-state")
	cfg := filepath.Join(dir, "config.yaml")
	_ = os.MkdirAll(rt, 0o700)
	_ = os.MkdirAll(state, 0o700)

	// 1. Пустое состояние -> applied=1, available=null, template=false.
	raw, err := ReadUpdatesJSON(rt, state, cfg)
	if err != nil {
		t.Fatal(err)
	}
	var m map[string]any
	if err := json.Unmarshal(raw, &m); err != nil {
		t.Fatal(err)
	}
	cs := m["config_schema"].(map[string]any)
	if cs["applied"] != float64(1) || cs["available"] != nil || cs["template"] != false {
		t.Fatalf("unexpected empty config_schema: %#v", cs)
	}

	// 2. Заполненное состояние: схемы 14/16, ведущий ноль "014" -> 14, fast.yaml в config.yaml.
	_ = os.WriteFile(filepath.Join(rt, "last-check.json"), []byte(`{"ok":true}`), 0o600)
	_ = os.WriteFile(filepath.Join(rt, "job.json"), []byte(`{"state":"done"}`), 0o600)
	_ = os.WriteFile(filepath.Join(rt, "job.log"), []byte("step 1\nstep 2\n"), 0o600)
	_ = os.WriteFile(filepath.Join(state, "config-schema-version"), []byte("014\n"), 0o600)
	_ = os.WriteFile(filepath.Join(state, "installed-manifest.txt"), []byte("RELEASE_TAG=1.17.75\nCONFIG_SCHEMA_VERSION=16\n"), 0o600)
	_ = os.WriteFile(cfg, []byte("proxy-providers:\n  fast:\n    path: ./fast.yaml\n"), 0o600)

	raw, err = ReadUpdatesJSON(rt, state, cfg)
	if err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal(raw, &m); err != nil {
		t.Fatal(err)
	}
	cs = m["config_schema"].(map[string]any)
	if cs["applied"] != float64(14) || cs["available"] != float64(16) || cs["template"] != true {
		t.Fatalf("unexpected full config_schema: %#v", cs)
	}
	if m["log"] != "step 1\nstep 2\n" {
		t.Fatalf("unexpected log: %#v", m["log"])
	}
}
