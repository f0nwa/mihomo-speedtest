package auth

import (
	"bytes"
	"crypto/pbkdf2"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"math/big"
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"time"
	"unicode/utf8"
)

const (
	AuthVersion            = 1
	PasswordAlgorithm      = "pbkdf2-hmac-sha256"
	PBKDF2SampleIterations = 10000
	PBKDF2TargetSeconds    = 0.3
	PBKDF2MinIterations    = 100000
	PBKDF2MaxIterations    = 600000
	CredentialsFile        = "credentials.json"
	SetupCodeFile          = "setup-code.sha256"
	SetupCodeAlphabet      = "23456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz"
	SetupCodeLength        = 20
	SessionVersion         = 1
	SessionIdleSeconds     = 12 * 60 * 60
)

type PasswordRecord struct {
	Algorithm  string `json:"algorithm"`
	Iterations int    `json:"iterations"`
	Salt       string `json:"salt"`
	Digest     string `json:"digest"`
}

type Credentials struct {
	Version  int            `json:"version"`
	Username string         `json:"username"`
	Password PasswordRecord `json:"password"`
}

type Session struct {
	Version   int     `json:"version"`
	Username  string  `json:"username"`
	CreatedAt float64 `json:"created_at"`
	LastSeen  float64 `json:"last_seen"`
	CSRF      string  `json:"csrf"`
}

type CreatedSession struct {
	ID   string `json:"id"`
	CSRF string `json:"csrf"`
}

type rateFile struct {
	Version  int       `json:"version"`
	Attempts []float64 `json:"attempts"`
}

// TokenValid проверяет формат 43-символьного urlsafe-base64 токена (32 случайных байта).
func TokenValid(s string) bool {
	if len(s) != 43 {
		return false
	}
	for i := 0; i < len(s); i++ {
		c := s[i]
		ok := (c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') || c == '-' || c == '_'
		if !ok {
			return false
		}
	}
	return true
}

func validUsername(u string) bool {
	if u == "" || !utf8.ValidString(u) {
		return false
	}
	n := 0
	for _, r := range u {
		n++
		if r < 32 || r == 127 {
			return false
		}
	}
	return n >= 1 && n <= 64
}

func isLowerHex64(s string) bool {
	if len(s) != 64 {
		return false
	}
	for i := 0; i < len(s); i++ {
		c := s[i]
		if !((c >= '0' && c <= '9') || (c >= 'a' && c <= 'f')) {
			return false
		}
	}
	return true
}

func choosePBKDF2Iterations(elapsed float64) int {
	if math.IsNaN(elapsed) || math.IsInf(elapsed, 0) || elapsed <= 0 {
		return PBKDF2MaxIterations
	}
	scaled := int(float64(PBKDF2SampleIterations) * PBKDF2TargetSeconds / elapsed)
	if scaled < PBKDF2MinIterations {
		return PBKDF2MinIterations
	}
	if scaled > PBKDF2MaxIterations {
		return PBKDF2MaxIterations
	}
	return scaled
}

func calibratePBKDF2Iterations() int {
	start := time.Now()
	_, _ = pbkdf2.Key(sha256.New, "calibration", []byte("mihomo-pbkdf2-calibration"), PBKDF2SampleIterations, sha256.Size)
	return choosePBKDF2Iterations(time.Since(start).Seconds())
}

func randomToken() (string, error) {
	buf := make([]byte, 32)
	if _, err := rand.Read(buf); err != nil {
		return "", err
	}
	return base64.RawURLEncoding.EncodeToString(buf), nil
}

func MakePasswordRecord(password string, iterations int, salt []byte) (PasswordRecord, error) {
	if password == "" {
		return PasswordRecord{}, errors.New("password must be non-empty")
	}
	if iterations == 0 {
		iterations = calibratePBKDF2Iterations()
	}
	if iterations < PBKDF2MinIterations || iterations > PBKDF2MaxIterations {
		return PasswordRecord{}, errors.New("iterations outside allowed range")
	}
	if len(salt) == 0 {
		salt = make([]byte, 16)
		if _, err := rand.Read(salt); err != nil {
			return PasswordRecord{}, err
		}
	}
	if len(salt) < 16 {
		return PasswordRecord{}, errors.New("salt must contain at least 16 bytes")
	}
	digest, err := pbkdf2.Key(sha256.New, password, salt, iterations, sha256.Size)
	if err != nil {
		return PasswordRecord{}, err
	}
	return PasswordRecord{
		Algorithm:  PasswordAlgorithm,
		Iterations: iterations,
		Salt:       base64.StdEncoding.EncodeToString(salt),
		Digest:     base64.StdEncoding.EncodeToString(digest),
	}, nil
}

func passwordRecordValid(rec PasswordRecord) bool {
	if rec.Algorithm != PasswordAlgorithm {
		return false
	}
	if rec.Iterations < PBKDF2MinIterations || rec.Iterations > PBKDF2MaxIterations {
		return false
	}
	salt, err := base64.StdEncoding.DecodeString(rec.Salt)
	if err != nil || len(salt) < 16 {
		return false
	}
	digest, err := base64.StdEncoding.DecodeString(rec.Digest)
	if err != nil || len(digest) != sha256.Size {
		return false
	}
	return true
}

func VerifyPassword(password string, rec PasswordRecord) bool {
	if password == "" || !passwordRecordValid(rec) {
		return false
	}
	salt, err := base64.StdEncoding.DecodeString(rec.Salt)
	if err != nil {
		return false
	}
	expected, err := base64.StdEncoding.DecodeString(rec.Digest)
	if err != nil {
		return false
	}
	actual, err := pbkdf2.Key(sha256.New, password, salt, rec.Iterations, sha256.Size)
	if err != nil {
		return false
	}
	return subtle.ConstantTimeCompare(actual, expected) == 1
}

func ensurePrivateDir(path string) error {
	if err := os.Mkdir(path, 0o700); err != nil && !errors.Is(err, os.ErrExist) {
		return err
	}
	var info syscall.Stat_t
	if err := syscall.Lstat(path, &info); err != nil {
		return err
	}
	if uint32(info.Mode)&syscall.S_IFMT != syscall.S_IFDIR {
		return fmt.Errorf("unsafe auth directory: %s: %w", path, syscall.ENOTDIR)
	}
	if int(info.Uid) != os.Geteuid() {
		return fmt.Errorf("auth directory owned by another user: %s: %w", path, syscall.EPERM)
	}
	fd, err := syscall.Open(path, syscall.O_RDONLY|syscall.O_DIRECTORY|syscall.O_NOFOLLOW, 0)
	if err != nil {
		return err
	}
	defer syscall.Close(fd)
	var opened syscall.Stat_t
	if err := syscall.Fstat(fd, &opened); err != nil {
		return err
	}
	if opened.Dev != info.Dev || opened.Ino != info.Ino {
		return fmt.Errorf("auth directory changed: %s: %w", path, syscall.EAGAIN)
	}
	return syscall.Fchmod(fd, 0o700)
}

func withExclusiveLock(dir, filename string, fn func() error) error {
	if err := ensurePrivateDir(dir); err != nil {
		return err
	}
	lockPath := filepath.Join(dir, filename)
	fd, err := syscall.Open(lockPath, syscall.O_RDWR|syscall.O_CREAT|syscall.O_NOFOLLOW, 0o600)
	if err != nil {
		return err
	}
	defer syscall.Close(fd)
	var info syscall.Stat_t
	if err := syscall.Fstat(fd, &info); err != nil {
		return err
	}
	if uint32(info.Mode)&syscall.S_IFMT != syscall.S_IFREG {
		return fmt.Errorf("unsafe auth lock: %s: %w", lockPath, syscall.EINVAL)
	}
	if err := syscall.Fchmod(fd, 0o600); err != nil {
		return err
	}
	if err := syscall.Flock(fd, syscall.LOCK_EX); err != nil {
		return err
	}
	defer syscall.Flock(fd, syscall.LOCK_UN)
	return fn()
}

func fsyncDir(dir string) {
	fd, err := syscall.Open(dir, syscall.O_RDONLY|syscall.O_DIRECTORY, 0)
	if err != nil {
		return
	}
	_ = syscall.Fsync(fd)
	_ = syscall.Close(fd)
}

func atomicWriteBytes(path string, payload []byte) error {
	dir := filepath.Dir(path)
	if err := ensurePrivateDir(dir); err != nil {
		return err
	}
	f, err := os.CreateTemp(dir, ".auth-*")
	if err != nil {
		return err
	}
	tmp := f.Name()
	cleanup := true
	defer func() {
		if cleanup {
			_ = os.Remove(tmp)
		}
	}()
	if _, err := f.Write(payload); err != nil {
		_ = f.Close()
		return err
	}
	if err := f.Chmod(0o600); err != nil {
		_ = f.Close()
		return err
	}
	if err := f.Sync(); err != nil {
		_ = f.Close()
		return err
	}
	if err := f.Close(); err != nil {
		return err
	}
	if err := os.Rename(tmp, path); err != nil {
		return err
	}
	cleanup = false
	fsyncDir(dir)
	return nil
}

func atomicWriteJSON(path string, value any) error {
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	if err := enc.Encode(value); err != nil {
		return err
	}
	return atomicWriteBytes(path, buf.Bytes())
}

func decodeStrictJSON(data []byte, dst any) error {
	dec := json.NewDecoder(bytes.NewReader(data))
	dec.DisallowUnknownFields()
	if err := dec.Decode(dst); err != nil {
		return err
	}
	if dec.More() {
		return errors.New("trailing json")
	}
	return nil
}

func credentialsPath(stateDir string) string {
	return filepath.Join(stateDir, CredentialsFile)
}

func setupCodePath(stateDir string) string {
	return filepath.Join(stateDir, SetupCodeFile)
}

func validCredentials(c *Credentials) bool {
	return c != nil && c.Version == AuthVersion && validUsername(c.Username) && passwordRecordValid(c.Password)
}

func LoadCredentials(stateDir string) *Credentials {
	data, err := os.ReadFile(credentialsPath(stateDir))
	if err != nil {
		return nil
	}
	var c Credentials
	if err := decodeStrictJSON(data, &c); err != nil {
		return nil
	}
	if !validCredentials(&c) {
		return nil
	}
	return &c
}

func HasCredentials(stateDir string) bool {
	return LoadCredentials(stateDir) != nil
}

func writeCredentialsUnlocked(stateDir, username, password string, iterations int) (*Credentials, error) {
	if !validUsername(username) {
		return nil, errors.New("invalid username")
	}
	rec, err := MakePasswordRecord(password, iterations, nil)
	if err != nil {
		return nil, err
	}
	creds := &Credentials{
		Version:  AuthVersion,
		Username: username,
		Password: rec,
	}
	if err := atomicWriteJSON(credentialsPath(stateDir), creds); err != nil {
		return nil, err
	}
	return creds, nil
}

func WriteCredentials(stateDir, username, password string, iterations int) (*Credentials, error) {
	var out *Credentials
	err := withExclusiveLock(stateDir, "auth.lock", func() error {
		var werr error
		out, werr = writeCredentialsUnlocked(stateDir, username, password, iterations)
		return werr
	})
	return out, err
}

func IsSetupPending(stateDir string) bool {
	data, err := os.ReadFile(setupCodePath(stateDir))
	if err != nil {
		return false
	}
	return isLowerHex64(strings.TrimSpace(string(data)))
}

func VerifySetupCode(stateDir, candidate string) bool {
	if candidate == "" {
		return false
	}
	data, err := os.ReadFile(setupCodePath(stateDir))
	if err != nil {
		return false
	}
	expected := strings.TrimSpace(string(data))
	if !isLowerHex64(expected) {
		return false
	}
	sum := sha256.Sum256([]byte(candidate))
	actual := hex.EncodeToString(sum[:])
	return subtle.ConstantTimeCompare([]byte(actual), []byte(expected)) == 1
}

func writeNewSetupCodeUnlocked(stateDir string) (string, error) {
	maxIdx := big.NewInt(int64(len(SetupCodeAlphabet)))
	var b strings.Builder
	b.Grow(SetupCodeLength)
	for i := 0; i < SetupCodeLength; i++ {
		n, err := rand.Int(rand.Reader, maxIdx)
		if err != nil {
			return "", err
		}
		b.WriteByte(SetupCodeAlphabet[n.Int64()])
	}
	code := b.String()
	sum := sha256.Sum256([]byte(code))
	line := hex.EncodeToString(sum[:]) + "\n"
	if err := atomicWriteBytes(setupCodePath(stateDir), []byte(line)); err != nil {
		return "", err
	}
	return code, nil
}

func ClearSessions(runtimeDir string) error {
	return withExclusiveLock(runtimeDir, "sessions.lock", func() error {
		sessionsDir := filepath.Join(runtimeDir, "sessions")
		fi, err := os.Lstat(sessionsDir)
		if err != nil {
			if errors.Is(err, os.ErrNotExist) {
				return nil
			}
			return err
		}
		if fi.Mode()&os.ModeSymlink != 0 {
			return os.Remove(sessionsDir)
		}
		if !fi.IsDir() {
			return nil
		}
		return os.RemoveAll(sessionsDir)
	})
}

func InitializeAuth(stateDir, runtimeDir string) (string, error) {
	var code string
	err := withExclusiveLock(stateDir, "auth.lock", func() error {
		if LoadCredentials(stateDir) != nil || IsSetupPending(stateDir) {
			return nil
		}
		var err error
		code, err = writeNewSetupCodeUnlocked(stateDir)
		if err != nil {
			return err
		}
		return ClearSessions(runtimeDir)
	})
	return code, err
}

func ResetAuth(stateDir, runtimeDir string) (string, error) {
	var code string
	err := withExclusiveLock(stateDir, "auth.lock", func() error {
		var err error
		code, err = writeNewSetupCodeUnlocked(stateDir)
		if err != nil {
			return err
		}
		if err := os.Remove(credentialsPath(stateDir)); err != nil && !errors.Is(err, os.ErrNotExist) {
			return err
		}
		fsyncDir(stateDir)
		return nil
	})
	if err != nil {
		return "", err
	}
	if err := ClearSessions(runtimeDir); err != nil {
		return "", err
	}
	return code, nil
}

func CompleteSetupAndCreateSession(stateDir, runtimeDir, code, username, password string, iterations int) (*CreatedSession, error) {
	var created *CreatedSession
	err := withExclusiveLock(stateDir, "auth.lock", func() error {
		if !VerifySetupCode(stateDir, code) {
			return errors.New("invalid setup code")
		}
		if _, err := writeCredentialsUnlocked(stateDir, username, password, iterations); err != nil {
			return err
		}
		if err := os.Remove(setupCodePath(stateDir)); err != nil && !errors.Is(err, os.ErrNotExist) {
			return err
		}
		fsyncDir(stateDir)
		var err error
		created, err = CreateSession(runtimeDir, username, 0)
		return err
	})
	return created, err
}

func AuthenticateAndCreateSession(stateDir, runtimeDir, username, password string) (*CreatedSession, error) {
	var created *CreatedSession
	err := withExclusiveLock(stateDir, "auth.lock", func() error {
		creds := LoadCredentials(stateDir)
		if creds == nil {
			return nil
		}
		validUser := subtle.ConstantTimeCompare([]byte(username), []byte(creds.Username)) == 1
		validPass := VerifyPassword(password, creds.Password)
		if !(validUser && validPass) {
			return nil
		}
		var err error
		created, err = CreateSession(runtimeDir, creds.Username, 0)
		return err
	})
	return created, err
}

func sessionPath(runtimeDir, sessionID string) string {
	if !TokenValid(sessionID) {
		return ""
	}
	sum := sha256.Sum256([]byte(sessionID))
	return filepath.Join(runtimeDir, "sessions", hex.EncodeToString(sum[:])+".json")
}

func validateSessionsDir(runtimeDir string, create bool) (bool, error) {
	sessionsDir := filepath.Join(runtimeDir, "sessions")
	if !create {
		if _, err := os.Lstat(sessionsDir); err != nil {
			if errors.Is(err, os.ErrNotExist) {
				return false, nil
			}
			return false, err
		}
	}
	if err := ensurePrivateDir(sessionsDir); err != nil {
		return false, err
	}
	return true, nil
}

func validSession(s *Session) bool {
	if s == nil || s.Version != SessionVersion || !validUsername(s.Username) {
		return false
	}
	if math.IsNaN(s.CreatedAt) || math.IsInf(s.CreatedAt, 0) {
		return false
	}
	if math.IsNaN(s.LastSeen) || math.IsInf(s.LastSeen, 0) {
		return false
	}
	return TokenValid(s.CSRF)
}

func nowSeconds(now float64) float64 {
	if now <= 0 || math.IsNaN(now) || math.IsInf(now, 0) {
		return float64(time.Now().UnixNano()) / 1e9
	}
	return now
}

func CreateSession(runtimeDir, username string, now float64) (*CreatedSession, error) {
	if !validUsername(username) {
		return nil, errors.New("invalid username")
	}
	ts := nowSeconds(now)
	sid, err := randomToken()
	if err != nil {
		return nil, err
	}
	csrf, err := randomToken()
	if err != nil {
		return nil, err
	}
	val := Session{
		Version:   SessionVersion,
		Username:  username,
		CreatedAt: ts,
		LastSeen:  ts,
		CSRF:      csrf,
	}
	err = withExclusiveLock(runtimeDir, "sessions.lock", func() error {
		if _, err := validateSessionsDir(runtimeDir, true); err != nil {
			return err
		}
		return atomicWriteJSON(sessionPath(runtimeDir, sid), val)
	})
	if err != nil {
		return nil, err
	}
	return &CreatedSession{ID: sid, CSRF: csrf}, nil
}

func LoadSession(runtimeDir, sessionID string, now float64, touch bool) (*Session, error) {
	p := sessionPath(runtimeDir, sessionID)
	if p == "" {
		return nil, nil
	}
	ts := nowSeconds(now)
	var out *Session
	err := withExclusiveLock(runtimeDir, "sessions.lock", func() error {
		exists, err := validateSessionsDir(runtimeDir, false)
		if err != nil || !exists {
			return err
		}
		data, err := os.ReadFile(p)
		if err != nil {
			_ = os.Remove(p)
			return nil
		}
		var s Session
		if err := decodeStrictJSON(data, &s); err != nil || !validSession(&s) {
			_ = os.Remove(p)
			return nil
		}
		if ts-s.LastSeen > SessionIdleSeconds {
			_ = os.Remove(p)
			return nil
		}
		if touch && ts != s.LastSeen {
			s.LastSeen = ts
			if err := atomicWriteJSON(p, s); err != nil {
				return err
			}
		}
		out = &s
		return nil
	})
	return out, err
}

func DestroySession(runtimeDir, sessionID string) error {
	p := sessionPath(runtimeDir, sessionID)
	if p == "" {
		return nil
	}
	return withExclusiveLock(runtimeDir, "sessions.lock", func() error {
		exists, err := validateSessionsDir(runtimeDir, false)
		if err != nil || !exists {
			return err
		}
		if err := os.Remove(p); err != nil && !errors.Is(err, os.ErrNotExist) {
			return err
		}
		return nil
	})
}

func VerifyCSRF(session *Session, candidate string) bool {
	if !validSession(session) || candidate == "" {
		return false
	}
	return subtle.ConstantTimeCompare([]byte(session.CSRF), []byte(candidate)) == 1
}

func loadRateAttempts(path string, now float64) []float64 {
	data, err := os.ReadFile(path)
	if err != nil {
		return nil
	}
	var rf rateFile
	if err := decodeStrictJSON(data, &rf); err != nil || rf.Version != 1 {
		return nil
	}
	out := make([]float64, 0, len(rf.Attempts))
	for _, ts := range rf.Attempts {
		if math.IsNaN(ts) || math.IsInf(ts, 0) || ts > now {
			return nil
		}
		out = append(out, ts)
	}
	return out
}

func ConsumeRateLimit(runtimeDir, bucket, key string, limit int, windowSeconds float64, now float64) (bool, int, error) {
	if bucket == "" || key == "" {
		return false, 0, errors.New("bucket and key must be non-empty")
	}
	if limit < 1 {
		return false, 0, errors.New("limit must be positive")
	}
	if windowSeconds <= 0 || math.IsNaN(windowSeconds) || math.IsInf(windowSeconds, 0) {
		return false, 0, errors.New("window must be positive")
	}
	ts := nowSeconds(now)
	if err := ensurePrivateDir(runtimeDir); err != nil {
		return false, 0, err
	}
	rateDir := filepath.Join(runtimeDir, "rate-limit")
	if err := ensurePrivateDir(rateDir); err != nil {
		return false, 0, err
	}
	sum := sha256.Sum256([]byte(bucket + "\x00" + key))
	identity := hex.EncodeToString(sum[:])
	dataPath := filepath.Join(rateDir, identity+".json")
	lockName := identity + ".lock"

	var allowed bool
	var retryAfter int
	err := withExclusiveLock(rateDir, lockName, func() error {
		attempts := loadRateAttempts(dataPath, ts)
		cutoff := ts - windowSeconds
		kept := attempts[:0]
		for _, a := range attempts {
			if a > cutoff {
				kept = append(kept, a)
			}
		}
		if len(kept) >= limit {
			retryAfter = int(math.Ceil(kept[0] + windowSeconds - ts))
			if retryAfter < 1 {
				retryAfter = 1
			}
			allowed = false
			return nil
		}
		kept = append(kept, ts)
		if err := atomicWriteJSON(dataPath, rateFile{Version: 1, Attempts: kept}); err != nil {
			return err
		}
		allowed = true
		retryAfter = 0
		return nil
	})
	return allowed, retryAfter, err
}
