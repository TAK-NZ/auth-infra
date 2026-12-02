package main

import (
	"errors"
	"net"
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
	"time"
)

type fakeConn struct{ bindErr error }

func (f fakeConn) Bind(dn, password string) error { return f.bindErr }
func (f fakeConn) Close()                         {}

// clock is a settable time source.
type clock struct{ t time.Time }

func (c *clock) now() time.Time { return c.t }

var refused = &net.OpError{Op: "dial", Err: os.NewSyscallError("connect", syscall.ECONNREFUSED)}

func testConfig(t *testing.T) config {
	t.Helper()
	return config{
		username:  "ldapservice",
		password:  "secret",
		baseDN:    "dc=ldap,dc=tak",
		addr:      "127.0.0.1:3389",
		bootGrace: 15 * time.Minute,
		stateDir:  t.TempDir(),
	}
}

func notListening(c *clock) deps {
	return deps{dial: func(string) (conn, error) { return nil, refused }, now: c.now}
}

func listening(bindErr error, c *clock) deps {
	return deps{dial: func(string) (conn, error) { return fakeConn{bindErr}, nil }, now: c.now}
}

func TestRefusedConnectionIsToleratedDuringBootGrace(t *testing.T) {
	cfg := testConfig(t)
	c := &clock{time.Unix(1_000_000, 0)}
	msg, err := probe(cfg, notListening(c))
	if err != nil || !strings.HasPrefix(msg, "starting") {
		t.Fatalf("first run: want starting and no error, got %q, %v", msg, err)
	}
	c.t = c.t.Add(14 * time.Minute)
	if _, err := probe(cfg, notListening(c)); err != nil {
		t.Fatalf("14 minutes in: want healthy, got %v", err)
	}
}

func TestRefusedConnectionFailsAfterBootGrace(t *testing.T) {
	cfg := testConfig(t)
	c := &clock{time.Unix(1_000_000, 0)}
	if _, err := probe(cfg, notListening(c)); err != nil {
		t.Fatal(err)
	}
	c.t = c.t.Add(15 * time.Minute)
	if _, err := probe(cfg, notListening(c)); err == nil {
		t.Fatal("at the end of the boot grace a refused connection must fail")
	}
}

func TestGraceIsCountedFromTheFirstRunNotFromEachRun(t *testing.T) {
	cfg := testConfig(t)
	c := &clock{time.Unix(1_000_000, 0)}
	for i := 0; i < 14; i++ { // a run a minute for 14 minutes
		if _, err := probe(cfg, notListening(c)); err != nil {
			t.Fatalf("minute %d: %v", i, err)
		}
		c.t = c.t.Add(time.Minute)
	}
	c.t = c.t.Add(2 * time.Minute) // 16 minutes after the first run
	if _, err := probe(cfg, notListening(c)); err == nil {
		t.Fatal("16 minutes after the first run must fail")
	}
}

func TestAfterFirstSuccessTheProbeIsStrict(t *testing.T) {
	cfg := testConfig(t)
	c := &clock{time.Unix(1_000_000, 0)}
	if _, err := probe(cfg, notListening(c)); err != nil {
		t.Fatal(err)
	}
	if _, err := probe(cfg, listening(nil, c)); err != nil {
		t.Fatalf("a successful bind must pass: %v", err)
	}
	if _, err := probe(cfg, notListening(c)); err == nil {
		t.Fatal("once the outpost has answered, a refused connection must fail at once, inside the grace")
	}
}

func TestRefusedCredentialIsNeverTolerated(t *testing.T) {
	cfg := testConfig(t)
	c := &clock{time.Unix(1_000_000, 0)}
	if _, err := probe(cfg, listening(errors.New("Invalid Credentials"), c)); err == nil {
		t.Fatal("a failed bind must fail even during the boot grace")
	}
}

func TestOnlyARefusedConnectionIsTolerated(t *testing.T) {
	cfg := testConfig(t)
	c := &clock{time.Unix(1_000_000, 0)}
	timeout := deps{dial: func(string) (conn, error) { return nil, &net.OpError{Op: "dial", Err: os.ErrDeadlineExceeded} }, now: c.now}
	if _, err := probe(cfg, timeout); err == nil {
		t.Fatal("a connection timeout must fail: something is listening or routing wrongly")
	}
}

func TestZeroGraceTurnsToleranceOff(t *testing.T) {
	cfg := testConfig(t)
	cfg.bootGrace = 0
	c := &clock{time.Unix(1_000_000, 0)}
	if _, err := probe(cfg, notListening(c)); err == nil {
		t.Fatal("with LDAP_PROBE_BOOT_GRACE=0 a refused connection must fail at once")
	}
	if _, err := os.Stat(filepath.Join(cfg.stateDir, firstRunFile)); err == nil {
		t.Fatal("no state file should be written when the tolerance is off")
	}
}

func TestUnwritableStateDirFallsBackToStrict(t *testing.T) {
	cfg := testConfig(t)
	cfg.stateDir = filepath.Join(cfg.stateDir, "does", "not", "exist")
	c := &clock{time.Unix(1_000_000, 0)}
	if _, err := probe(cfg, notListening(c)); err == nil {
		t.Fatal("if the first run cannot be recorded the probe must be strict, not tolerant for ever")
	}
}

func TestRealDialToAClosedPortIsRecognisedAsRefused(t *testing.T) {
	l, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	addr := l.Addr().String()
	_ = l.Close()
	_, err = realDial(addr)
	if err == nil {
		t.Fatal("expected an error for a closed port")
	}
	if !isRefused(err) {
		t.Fatalf("the error from the LDAP client must unwrap to ECONNREFUSED, got %T: %v", err, err)
	}
}

func TestConfigFromEnv(t *testing.T) {
	t.Setenv("LDAP_PROBE_USERNAME", "u")
	t.Setenv("LDAP_PROBE_PASSWORD", "p")
	t.Setenv("LDAP_PROBE_BASE_DN", "dc=x")
	cfg, err := configFromEnv()
	if err != nil || cfg.bootGrace != 15*time.Minute || cfg.addr != "127.0.0.1:3389" || cfg.stateDir != "/tmp" {
		t.Fatalf("defaults: %+v, %v", cfg, err)
	}
	t.Setenv("LDAP_PROBE_BOOT_GRACE", "90s")
	if cfg, err = configFromEnv(); err != nil || cfg.bootGrace != 90*time.Second {
		t.Fatalf("90s: %+v, %v", cfg, err)
	}
	t.Setenv("LDAP_PROBE_BOOT_GRACE", "soon")
	if _, err = configFromEnv(); err == nil {
		t.Fatal("a value that is not a duration must be refused")
	}
	t.Setenv("LDAP_PROBE_BOOT_GRACE", "-1m")
	if _, err = configFromEnv(); err == nil {
		t.Fatal("a negative duration must be refused")
	}
	t.Setenv("LDAP_PROBE_BOOT_GRACE", "")
	t.Setenv("LDAP_PROBE_PASSWORD", "")
	if _, err = configFromEnv(); err == nil {
		t.Fatal("a missing password must be refused")
	}
}
