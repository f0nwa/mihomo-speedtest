package auth

import (
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"testing"
	"time"
)

func pythonAuthPath(t *testing.T) string {
	t.Helper()
	_, file, _, ok := runtime.Caller(0)
	if !ok {
		t.Fatal("cannot locate test file")
	}
	// web-go/internal/auth/auth_test.go -> repo root -> web/stats_auth.py
	p := filepath.Join(filepath.Dir(file), "..", "..", "..", "web", "stats_auth.py")
	if _, err := os.Stat(p); err != nil {
		t.Fatalf("stats_auth.py not found at %s: %v", p, err)
	}
	return p
}

func runPython(t *testing.T, script string, args ...string) string {
	t.Helper()
	cmdArgs := append([]string{"-B", "-c", script}, args...)
	cmd := exec.Command("python3", cmdArgs...)
	out, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("python3 failed: %v\noutput:\n%s", err, string(out))
	}
	return strings.TrimSpace(string(out))
}

func TestSetupLoginSessionLogoutResetLifecycle(t *testing.T) {
	base := t.TempDir()
	stateDir := filepath.Join(base, "state")
	runtimeDir := filepath.Join(base, "runtime")

	if HasCredentials(stateDir) || IsSetupPending(stateDir) {
		t.Fatal("empty dir must be uninitialized")
	}

	code, err := InitializeAuth(stateDir, runtimeDir)
	if err != nil || len(code) != SetupCodeLength {
		t.Fatalf("InitializeAuth failed: code=%q err=%v", code, err)
	}
	if !IsSetupPending(stateDir) {
		t.Fatal("expected setup pending")
	}
	// Повторный InitializeAuth не перезаписывает состояние.
	code2, err := InitializeAuth(stateDir, runtimeDir)
	if err != nil || code2 != "" {
		t.Fatalf("second InitializeAuth must return empty, got code=%q err=%v", code2, err)
	}

	// Неверный код -> ошибка.
	if _, err := CompleteSetupAndCreateSession(stateDir, runtimeDir, "wrong", "admin", "secret", PBKDF2MinIterations); err == nil {
		t.Fatal("expected error on wrong setup code")
	}

	// Верный код + Unicode логин.
	created, err := CompleteSetupAndCreateSession(stateDir, runtimeDir, code, "админ", "секрет", PBKDF2MinIterations)
	if err != nil {
		t.Fatalf("CompleteSetupAndCreateSession failed: %v", err)
	}
	if !TokenValid(created.ID) || !TokenValid(created.CSRF) {
		t.Fatalf("invalid tokens: %+v", created)
	}
	if IsSetupPending(stateDir) || !HasCredentials(stateDir) {
		t.Fatal("credentials must exist and setup-code must be removed")
	}

	// Проверка прав 0600 на credentials.json и 0700 на stateDir.
	if st, err := os.Stat(stateDir); err != nil || st.Mode().Perm() != 0o700 {
		t.Fatalf("stateDir mode=%o err=%v", st.Mode().Perm(), err)
	}
	if st, err := os.Stat(filepath.Join(stateDir, CredentialsFile)); err != nil || st.Mode().Perm() != 0o600 {
		t.Fatalf("credentials mode=%o err=%v", st.Mode().Perm(), err)
	}

	// Загрузка сессии, CSRF и idle timeout.
	now := float64(time.Now().Unix())
	sess, err := LoadSession(runtimeDir, created.ID, now+10, true)
	if err != nil || sess == nil || sess.Username != "админ" {
		t.Fatalf("LoadSession failed: sess=%+v err=%v", sess, err)
	}
	if !VerifyCSRF(sess, created.CSRF) || VerifyCSRF(sess, "bad") {
		t.Fatal("VerifyCSRF mismatch")
	}
	// Истечение после SessionIdleSeconds.
	expired, err := LoadSession(runtimeDir, created.ID, now+10+SessionIdleSeconds+1, true)
	if err != nil || expired != nil {
		t.Fatalf("expected expired session to return nil, got sess=%+v err=%v", expired, err)
	}

	// Вход с неверным и верным паролем.
	bad, err := AuthenticateAndCreateSession(stateDir, runtimeDir, "админ", "wrong")
	if err != nil || bad != nil {
		t.Fatalf("wrong password must fail: %+v err=%v", bad, err)
	}
	good, err := AuthenticateAndCreateSession(stateDir, runtimeDir, "админ", "секрет")
	if err != nil || good == nil {
		t.Fatalf("valid login failed: %+v err=%v", good, err)
	}

	// Выход удаляет сессию.
	if err := DestroySession(runtimeDir, good.ID); err != nil {
		t.Fatalf("DestroySession failed: %v", err)
	}
	afterLogout, err := LoadSession(runtimeDir, good.ID, now+20, false)
	if err != nil || afterLogout != nil {
		t.Fatalf("session survived logout: %+v err=%v", afterLogout, err)
	}

	// Сброс очищает credentials и сессии.
	s2, err := CreateSession(runtimeDir, "админ", now+30)
	if err != nil {
		t.Fatal(err)
	}
	resetCode, err := ResetAuth(stateDir, runtimeDir)
	if err != nil || len(resetCode) != SetupCodeLength {
		t.Fatalf("ResetAuth failed: code=%q err=%v", resetCode, err)
	}
	if HasCredentials(stateDir) || !IsSetupPending(stateDir) {
		t.Fatal("ResetAuth did not clear credentials or create setup code")
	}
	afterReset, err := LoadSession(runtimeDir, s2.ID, now+35, false)
	if err != nil || afterReset != nil {
		t.Fatalf("session survived reset: %+v err=%v", afterReset, err)
	}
}

func TestRateLimitWindowAndRetryAfter(t *testing.T) {
	runtimeDir := t.TempDir()
	base := 1700000000.0
	for i := 0; i < 3; i++ {
		ok, retry, err := ConsumeRateLimit(runtimeDir, "login", "127.0.0.1", 3, 60, base+float64(i))
		if err != nil || !ok || retry != 0 {
			t.Fatalf("attempt %d: ok=%v retry=%d err=%v", i, ok, retry, err)
		}
	}
	ok, retry, err := ConsumeRateLimit(runtimeDir, "login", "127.0.0.1", 3, 60, base+10)
	if err != nil || ok || retry != 50 {
		t.Fatalf("expected limit exceeded retry=50, got ok=%v retry=%d err=%v", ok, retry, err)
	}
	// После истечения окна попытка снова разрешена.
	ok, retry, err = ConsumeRateLimit(runtimeDir, "login", "127.0.0.1", 3, 60, base+61)
	if err != nil || !ok || retry != 0 {
		t.Fatalf("expected allowed after window, got ok=%v retry=%d err=%v", ok, retry, err)
	}
}

func TestUnsafePathsRejected(t *testing.T) {
	base := t.TempDir()
	realDir := filepath.Join(base, "real")
	if err := os.MkdirAll(realDir, 0o700); err != nil {
		t.Fatal(err)
	}

	// Симлинк вместо stateDir должен отклоняться.
	symState := filepath.Join(base, "sym-state")
	if err := os.Symlink(realDir, symState); err != nil {
		t.Fatal(err)
	}
	if _, err := InitializeAuth(symState, filepath.Join(base, "rt")); err == nil {
		t.Fatal("symlink stateDir must be rejected")
	}

	// Обычный файл вместо stateDir должен отклоняться.
	fileState := filepath.Join(base, "file-state")
	if err := os.WriteFile(fileState, []byte("x"), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := InitializeAuth(fileState, filepath.Join(base, "rt2")); err == nil {
		t.Fatal("regular file stateDir must be rejected")
	}

	// Симлинк вместо auth.lock должен отклоняться.
	lockState := filepath.Join(base, "lock-state")
	if err := os.MkdirAll(lockState, 0o700); err != nil {
		t.Fatal(err)
	}
	target := filepath.Join(base, "target.txt")
	if err := os.WriteFile(target, []byte("keep"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(target, filepath.Join(lockState, "auth.lock")); err != nil {
		t.Fatal(err)
	}
	if _, err := InitializeAuth(lockState, filepath.Join(base, "rt3")); err == nil {
		t.Fatal("symlink auth.lock must be rejected")
	}
}

func TestConcurrentAuthAndRateLimit(t *testing.T) {
	base := t.TempDir()
	stateDir := filepath.Join(base, "state")
	runtimeDir := filepath.Join(base, "runtime")

	if _, err := WriteCredentials(stateDir, "admin", "secret", PBKDF2MinIterations); err != nil {
		t.Fatal(err)
	}

	var wg sync.WaitGroup
	errCh := make(chan error, 16)
	for i := 0; i < 6; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			res, err := AuthenticateAndCreateSession(stateDir, runtimeDir, "admin", "secret")
			if err != nil {
				errCh <- err
				return
			}
			if res == nil {
				errCh <- os.ErrInvalid
				return
			}
			sess, err := LoadSession(runtimeDir, res.ID, float64(time.Now().Unix())+1, true)
			if err != nil || sess == nil {
				errCh <- os.ErrNotExist
			}
		}()
	}

	var allowed int
	var mu sync.Mutex
	for i := 0; i < 8; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			ok, _, err := ConsumeRateLimit(runtimeDir, "login", "10.0.0.1", 5, 300, 1700000100.0)
			if err != nil {
				errCh <- err
				return
			}
			if ok {
				mu.Lock()
				allowed++
				mu.Unlock()
			}
		}()
	}
	wg.Wait()
	close(errCh)
	for err := range errCh {
		t.Fatalf("concurrent error: %v", err)
	}
	if allowed != 5 {
		t.Fatalf("expected exactly 5 allowed attempts under concurrency, got %d", allowed)
	}
}

func TestBidirectionalCompatibilityWithPython(t *testing.T) {
	pyMod := pythonAuthPath(t)
	base := t.TempDir()
	stateDir := filepath.Join(base, "state")
	runtimeDir := filepath.Join(base, "runtime")

	// 1. Python -> Go: Python создаёт setup-code, credentials, session и rate-limit; Go их читает.
	pyOut := runPython(t, `
import importlib.util, json, sys
spec = importlib.util.spec_from_file_location("stats_auth", sys.argv[1])
mod = importlib.util.module_from_spec(spec); spec.loader.exec_module(mod)
state, rt = sys.argv[2], sys.argv[3]
code = mod.reset_auth(state, rt)
sess = mod.complete_setup_and_create_session(state, rt, code, "админ", "пароль-123", iterations=mod.PBKDF2_MIN_ITERATIONS)
mod.consume_rate_limit(rt, "login", "192.168.10.5", 2, 300, now=1700000000.0)
print(json.dumps(sess))
`, pyMod, stateDir, runtimeDir)

	var pySess CreatedSession
	if err := json.Unmarshal([]byte(pyOut), &pySess); err != nil {
		t.Fatalf("bad python json %q: %v", pyOut, err)
	}

	// Go читает credentials и сессию, созданные Python.
	creds := LoadCredentials(stateDir)
	if creds == nil || creds.Username != "админ" {
		t.Fatalf("Go failed to load Python credentials: %+v", creds)
	}
	goLogin, err := AuthenticateAndCreateSession(stateDir, runtimeDir, "админ", "пароль-123")
	if err != nil || goLogin == nil {
		t.Fatalf("Go failed to authenticate against Python credentials: %+v err=%v", goLogin, err)
	}
	loadedPySess, err := LoadSession(runtimeDir, pySess.ID, float64(time.Now().Unix())+5, true)
	if err != nil || loadedPySess == nil || !VerifyCSRF(loadedPySess, pySess.CSRF) {
		t.Fatalf("Go failed to load Python session: %+v err=%v", loadedPySess, err)
	}

	// Go добирает rate-limit, начатый Python.
	ok2, _, err := ConsumeRateLimit(runtimeDir, "login", "192.168.10.5", 2, 300, 1700000010.0)
	if err != nil || !ok2 {
		t.Fatalf("expected 2nd attempt allowed, got ok=%v err=%v", ok2, err)
	}
	ok3, retry3, err := ConsumeRateLimit(runtimeDir, "login", "192.168.10.5", 2, 300, 1700000020.0)
	if err != nil || ok3 || retry3 <= 0 {
		t.Fatalf("expected 3rd attempt blocked, got ok=%v retry=%d err=%v", ok3, retry3, err)
	}

	// 2. Go -> Python (откат): Go создаёт новые credentials и сессию; Python их читает и проверяет.
	stateDir2 := filepath.Join(base, "state2")
	runtimeDir2 := filepath.Join(base, "runtime2")
	goCode, err := ResetAuth(stateDir2, runtimeDir2)
	if err != nil {
		t.Fatal(err)
	}
	goCreated, err := CompleteSetupAndCreateSession(stateDir2, runtimeDir2, goCode, "admin", "go-pass-456", PBKDF2MinIterations)
	if err != nil {
		t.Fatal(err)
	}
	_, _, err = ConsumeRateLimit(runtimeDir2, "login", "192.168.10.9", 1, 300, 1700000000.0)
	if err != nil {
		t.Fatal(err)
	}

	pyVerify := runPython(t, `
import importlib.util, json, sys
spec = importlib.util.spec_from_file_location("stats_auth", sys.argv[1])
mod = importlib.util.module_from_spec(spec); spec.loader.exec_module(mod)
state, rt, sid, csrf = sys.argv[2], sys.argv[3], sys.argv[4], sys.argv[5]
creds = mod.load_credentials(state)
assert creds is not None and creds["username"] == "admin", f"bad creds: {creds}"
login = mod.authenticate_and_create_session(state, rt, "admin", "go-pass-456")
assert login is not None, "python login against Go credentials failed"
sess = mod.load_session(rt, sid, touch=False)
assert sess is not None and mod.verify_csrf(sess, csrf), f"python failed to read Go session: {sess}"
ok, retry = mod.consume_rate_limit(rt, "login", "192.168.10.9", 1, 300, now=1700000010.0)
assert (not ok) and retry == 290, f"unexpected rate limit: {ok} {retry}"
print("OK")
`, pyMod, stateDir2, runtimeDir2, goCreated.ID, goCreated.CSRF)

	if pyVerify != "OK" {
		t.Fatalf("unexpected python verification output: %q", pyVerify)
	}
}
