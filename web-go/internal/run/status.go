package run

import (
	"errors"
	"io"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
)

// Status отражает JSON-контракт GET /api/run из web/stats_run.sh.
type Status struct {
	Running bool `json:"running"`
	Started bool `json:"started"`
}

// ProcessAlive проверяет существование процесса через сигнал 0 без изменения его состояния.
func ProcessAlive(pid int) bool {
	if pid <= 0 {
		return false
	}
	err := syscall.Kill(pid, 0)
	return err == nil || errors.Is(err, syscall.EPERM)
}

func parsePositiveDecimalPID(raw string) (int, bool) {
	if raw == "" {
		return 0, false
	}
	for i := 0; i < len(raw); i++ {
		if raw[i] < '0' || raw[i] > '9' {
			return 0, false
		}
	}
	pid, err := strconv.Atoi(raw)
	if err != nil || pid <= 0 {
		return 0, false
	}
	return pid, true
}

func readLockPID(lock string) (int, bool) {
	f, err := os.Open(filepath.Join(lock, "pid"))
	if err != nil {
		return 0, false
	}
	defer f.Close()
	buf, err := io.ReadAll(io.LimitReader(f, 64))
	if err != nil {
		return 0, false
	}
	return parsePositiveDecimalPID(strings.TrimSpace(string(buf)))
}

func readStartPID(lock string) (int, bool) {
	target, err := os.Readlink(lock + ".start")
	if err != nil {
		return 0, false
	}
	return parsePositiveDecimalPID(target)
}

// Read читает состояние замера из lock/pid и символьной ссылки lock.start.
// Не создаёт и не удаляет файлы, не посылает сигналов изменения состояния.
func Read(lock string, alive func(int) bool) Status {
	if alive == nil {
		alive = ProcessAlive
	}
	if pid, ok := readLockPID(lock); ok && alive(pid) {
		return Status{Running: true, Started: false}
	}
	if pid, ok := readStartPID(lock); ok && alive(pid) {
		return Status{Running: true, Started: false}
	}
	return Status{Running: false, Started: false}
}
