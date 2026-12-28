package run

import (
	"os"
	"path/filepath"
	"strconv"
	"testing"
)

func TestStartIsRunning(t *testing.T) {
	lock := filepath.Join(t.TempDir(), "mst.lock")
	if err := os.Symlink("42", lock+".start"); err != nil {
		t.Fatal(err)
	}
	got := Read(lock, func(pid int) bool { return pid == 42 })
	if !got.Running || got.Started {
		t.Fatalf("unexpected status %+v", got)
	}
}

func TestIdle(t *testing.T) {
	lock := filepath.Join(t.TempDir(), "mst.lock")
	called := false
	got := Read(lock, func(pid int) bool {
		called = true
		return true
	})
	if got.Running || got.Started {
		t.Fatalf("expected idle, got %+v", got)
	}
	if called {
		t.Fatal("alive callback must not be called when lock files do not exist")
	}
}

func TestLockPIDStates(t *testing.T) {
	lock := filepath.Join(t.TempDir(), "mst.lock")
	if err := os.MkdirAll(lock, 0o755); err != nil {
		t.Fatal(err)
	}
	pidFile := filepath.Join(lock, "pid")
	if err := os.WriteFile(pidFile, []byte("12345\n"), 0o600); err != nil {
		t.Fatal(err)
	}

	got := Read(lock, func(pid int) bool { return pid == 12345 })
	if !got.Running || got.Started {
		t.Fatalf("expected running=true, got %+v", got)
	}

	got = Read(lock, func(pid int) bool { return false })
	if got.Running || got.Started {
		t.Fatalf("expected running=false for dead pid, got %+v", got)
	}
}

func TestInvalidPIDsIgnored(t *testing.T) {
	// Случай совместимости с web/stats_run.sh:
	// принимаются только положительные десятичные PID (без знака, нуля и нецифровых символов).
	invalid := []string{"", " ", "0", "000", "-1", "+5", "abc", "12abc", "12 34", "99999999999999999999999"}

	for _, raw := range invalid {
		t.Run("lock_pid/"+raw, func(t *testing.T) {
			lock := filepath.Join(t.TempDir(), "mst.lock")
			if err := os.MkdirAll(lock, 0o755); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(filepath.Join(lock, "pid"), []byte(raw+"\n"), 0o600); err != nil {
				t.Fatal(err)
			}
			called := false
			got := Read(lock, func(pid int) bool {
				called = true
				return true
			})
			if got.Running || got.Started || called {
				t.Fatalf("invalid pid %q must be ignored: got=%+v called=%v", raw, got, called)
			}
		})
	}

	for _, raw := range []string{"0", "-7", "+7", "abc", "42x"} {
		t.Run("start_symlink/"+raw, func(t *testing.T) {
			lock := filepath.Join(t.TempDir(), "mst.lock")
			if err := os.Symlink(raw, lock+".start"); err != nil {
				t.Fatal(err)
			}
			called := false
			got := Read(lock, func(pid int) bool {
				called = true
				return true
			})
			if got.Running || got.Started || called {
				t.Fatalf("invalid start symlink %q must be ignored: got=%+v called=%v", raw, got, called)
			}
		})
	}
}

func TestStartNonSymlinkIgnoredAndReadOnly(t *testing.T) {
	dir := t.TempDir()
	lock := filepath.Join(dir, "mst.lock")
	startPath := lock + ".start"
	if err := os.WriteFile(startPath, []byte("42\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	called := false
	got := Read(lock, func(pid int) bool {
		called = true
		return true
	})
	if got.Running || called {
		t.Fatalf("non-symlink lock.start must be ignored: got=%+v called=%v", got, called)
	}
	// Read не удаляет и не создаёт файлы.
	if _, err := os.Stat(startPath); err != nil {
		t.Fatalf("lock.start was unexpectedly modified: %v", err)
	}
	if _, err := os.Stat(lock); !os.IsNotExist(err) {
		t.Fatalf("lock dir must not be created by Read, err=%v", err)
	}
}

func TestDefaultAliveUsesCurrentProcess(t *testing.T) {
	lock := filepath.Join(t.TempDir(), "mst.lock")
	if err := os.MkdirAll(lock, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(lock, "pid"), []byte(strconv.Itoa(os.Getpid())+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	got := Read(lock, nil)
	if !got.Running || got.Started {
		t.Fatalf("expected current process to be alive, got %+v", got)
	}
}
