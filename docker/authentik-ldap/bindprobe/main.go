// ldap-bind-probe is the ECS container health check for the Authentik LDAP outpost.
//
// It binds to the outpost on localhost with the same service account (and the same bind DN
// string) that TAK Server uses, and exits 0 only if the bind succeeds.
//
// Why a bind and not `/ldap healthcheck`: `/ldap healthcheck` only proves the process is up.
// A bind through the outpost's own listener sees the same result TAK Server sees, so a service
// account that the outpost refuses turns the container unhealthy and ECS replaces the task.
// Up to Authentik 2026.11.0 the outpost cached every bind result in memory, keyed on DN and
// password, failures included, so after an Authentik outage a stale refusal for the TAK service
// account was served for as long as the process lived. 2026.11.1 caches only accepted binds
// (upstream #24582); the probe stays as the check that the bind path works end to end.
//
// Start-up. In cached mode the outpost syncs the whole directory before it opens its listener,
// which takes minutes for a large directory (about 5 minutes at 10,000 users), and ECS caps a
// container's start period at 300 s. Until the probe has bound successfully once, a refused
// connection (nothing is listening yet) therefore counts as healthy for LDAP_PROBE_BOOT_GRACE
// (default 15 minutes, counted from the first run of the probe, which is within one health
// check interval of the container start). The NLB health check keeps traffic away until the
// listener opens. After the first successful bind the probe is strict, as before, and a
// refused credential or a failed bind is never tolerated, only a refused connection.
//
// Configuration (environment):
//
//	LDAP_PROBE_USERNAME   service account name, for example "ldapservice"
//	LDAP_PROBE_PASSWORD   service account password
//	LDAP_PROBE_BASE_DN    LDAP base DN, for example "dc=ldap,dc=tak"
//	LDAP_PROBE_ADDR       host:port of the outpost, default 127.0.0.1:3389
//	LDAP_PROBE_BOOT_GRACE how long a refused connection is tolerated before the first successful
//	                      bind, a Go duration, default 15m; 0 turns the tolerance off
//	LDAP_PROBE_STATE_DIR  directory for the two small state files, default /tmp
package main

import (
	"errors"
	"fmt"
	"net"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"time"

	ldap "github.com/go-ldap/ldap/v3"
)

const (
	dialTimeout = 5 * time.Second
	opTimeout   = 10 * time.Second

	defaultAddr      = "127.0.0.1:3389"
	defaultBootGrace = 15 * time.Minute
	defaultStateDir  = "/tmp"

	firstRunFile = "ldap-bind-probe-first-run"
	readyFile    = "ldap-bind-probe-ready"
)

// config is what the probe needs; main fills it from the environment.
type config struct {
	username  string
	password  string
	baseDN    string
	addr      string
	bootGrace time.Duration
	stateDir  string
}

// conn is the part of an LDAP connection that the probe uses.
type conn interface {
	Bind(dn, password string) error
	Close()
}

// deps are the things a test replaces.
type deps struct {
	dial func(addr string) (conn, error)
	now  func() time.Time
}

type ldapConn struct{ c *ldap.Conn }

func (l ldapConn) Bind(dn, password string) error { return l.c.Bind(dn, password) }
func (l ldapConn) Close()                         { _ = l.c.Close() }

func realDial(addr string) (conn, error) {
	c, err := ldap.DialURL("ldap://"+addr, ldap.DialWithDialer(&net.Dialer{Timeout: dialTimeout}))
	if err != nil {
		return nil, err
	}
	c.SetTimeout(opTimeout)
	return ldapConn{c}, nil
}

// isRefused reports whether err is a refused connection: nothing is listening on the port.
func isRefused(err error) bool {
	return errors.Is(err, syscall.ECONNREFUSED)
}

// firstRun returns the time the probe first ran in this container, and records it if it is the
// first run. If the state directory cannot be written it returns ok=false, and the probe is
// strict (it behaves as it did before the start-up tolerance existed).
func firstRun(dir string, now time.Time) (t time.Time, ok bool) {
	path := filepath.Join(dir, firstRunFile)
	if b, err := os.ReadFile(path); err == nil {
		if secs, perr := strconv.ParseInt(strings.TrimSpace(string(b)), 10, 64); perr == nil {
			return time.Unix(secs, 0), true
		}
	}
	if err := os.WriteFile(path, []byte(strconv.FormatInt(now.Unix(), 10)), 0o644); err != nil {
		return time.Time{}, false
	}
	return now, true
}

func isReady(dir string) bool {
	_, err := os.Stat(filepath.Join(dir, readyFile))
	return err == nil
}

func markReady(dir string) {
	_ = os.WriteFile(filepath.Join(dir, readyFile), []byte("1"), 0o644)
}

// probe returns nil when the container is healthy. The returned message is for the log.
func probe(cfg config, d deps) (message string, err error) {
	ready := isReady(cfg.stateDir)
	var first time.Time
	tolerate := false
	if !ready && cfg.bootGrace > 0 {
		if t, ok := firstRun(cfg.stateDir, d.now()); ok {
			first, tolerate = t, true
		}
	}

	c, err := d.dial(cfg.addr)
	if err != nil {
		if tolerate && isRefused(err) {
			if age := d.now().Sub(first); age < cfg.bootGrace {
				return fmt.Sprintf("starting: %s is not listening yet (%s of %s)", cfg.addr, age.Round(time.Second), cfg.bootGrace), nil
			}
		}
		return "", fmt.Errorf("cannot connect to %s: %w", cfg.addr, err)
	}
	defer c.Close()

	// Must match the DN TAK Server binds with, because the outpost caches per DN string.
	dn := fmt.Sprintf("cn=%s,ou=users,%s", cfg.username, cfg.baseDN)
	if err := c.Bind(dn, cfg.password); err != nil {
		return "", fmt.Errorf("bind as %q failed: %w", dn, err)
	}
	if !ready {
		markReady(cfg.stateDir)
	}
	return "", nil
}

func configFromEnv() (config, error) {
	cfg := config{
		username:  os.Getenv("LDAP_PROBE_USERNAME"),
		password:  os.Getenv("LDAP_PROBE_PASSWORD"),
		baseDN:    os.Getenv("LDAP_PROBE_BASE_DN"),
		addr:      os.Getenv("LDAP_PROBE_ADDR"),
		bootGrace: defaultBootGrace,
		stateDir:  os.Getenv("LDAP_PROBE_STATE_DIR"),
	}
	if cfg.addr == "" {
		cfg.addr = defaultAddr
	}
	if cfg.stateDir == "" {
		cfg.stateDir = defaultStateDir
	}
	if v := os.Getenv("LDAP_PROBE_BOOT_GRACE"); v != "" {
		g, err := time.ParseDuration(v)
		if err != nil || g < 0 {
			return cfg, fmt.Errorf("LDAP_PROBE_BOOT_GRACE %q is not a duration", v)
		}
		cfg.bootGrace = g
	}
	if cfg.username == "" || cfg.password == "" || cfg.baseDN == "" {
		return cfg, errors.New("LDAP_PROBE_USERNAME, LDAP_PROBE_PASSWORD and LDAP_PROBE_BASE_DN must be set")
	}
	return cfg, nil
}

func main() {
	cfg, err := configFromEnv()
	if err != nil {
		fmt.Fprintf(os.Stderr, "ldap-bind-probe: %v\n", err)
		os.Exit(1)
	}
	msg, err := probe(cfg, deps{dial: realDial, now: time.Now})
	if err != nil {
		fmt.Fprintf(os.Stderr, "ldap-bind-probe: %v\n", err)
		os.Exit(1)
	}
	if msg != "" {
		fmt.Println("ldap-bind-probe: " + msg)
	}
}
