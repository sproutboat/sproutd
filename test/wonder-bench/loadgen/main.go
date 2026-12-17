// Closed-loop HTTP/1.1 keep-alive load generator for the Wonder-style bench.
// loadgen -c 32 -d 10s -path /x?q=1 [-H "name: value"]... -target host:port[|Host] ... [-warm 2s] [-expect 200]
// Each of the c workers loops: pick a target (round-robin by worker index offset, random per request when several),
// send, read a full response (Content-Length or chunked), count it. Prints one JSON line.
package main

import (
	"bufio"
	"bytes"
	"encoding/json"
	"flag"
	"fmt"
	"io"
	"math/rand"
	"net"
	"os"
	"sort"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

type multi []string

func (m *multi) String() string     { return strings.Join(*m, ",") }
func (m *multi) Set(s string) error { *m = append(*m, s); return nil }

type target struct {
	addr string
	req  []byte
}

type conn struct {
	c net.Conn
	r *bufio.Reader
}

func main() {
	var headers, targets multi
	c := flag.Int("c", 32, "connections (concurrent workers)")
	d := flag.Duration("d", 10*time.Second, "measured duration")
	warm := flag.Duration("warm", 2*time.Second, "warm-up duration, not counted")
	path := flag.String("path", "/", "request path")
	expect := flag.Int("expect", 200, "expected status")
	rate := flag.Int("rate", 0, "open-loop arrivals per second (0 = closed loop)")
	queue := flag.Int("queue", 100000, "open-loop queue depth; arrivals with no slot are dropped")
	intervalStart := flag.Duration("interval", 0, "open-loop window line interval (0 = summary only)")
	flag.Var(&headers, "H", "extra request header")
	flag.Var(&targets, "target", "host:port or host:port|HostHeader")
	flag.Parse()
	var ts []target
	for _, t := range targets {
		addr, host := t, t
		if i := strings.Index(t, "|"); i >= 0 {
			addr, host = t[:i], t[i+1:]
		}
		var b bytes.Buffer
		fmt.Fprintf(&b, "GET %s HTTP/1.1\r\nHost: %s\r\n", *path, host)
		for _, h := range headers {
			b.WriteString(h + "\r\n")
		}
		b.WriteString("\r\n")
		ts = append(ts, target{addr, b.Bytes()})
	}
	if len(ts) == 0 {
		fmt.Fprintln(os.Stderr, "no target")
		os.Exit(2)
	}
	if *rate > 0 {
		if *intervalStart < 0 {
			fmt.Fprintln(os.Stderr, "-interval must not be negative")
			os.Exit(2)
		}
		res := runOpen(ts, *c, *rate, *queue, *d, *warm, *intervalStart, *expect)
		json.NewEncoder(os.Stdout).Encode(res)
		return
	}
	var phase atomic.Int32 // 0 warm, 1 measure, 2 stop
	var okc, bad, errc, all atomic.Int64
	var mu sync.Mutex
	var lats []time.Duration
	var wg sync.WaitGroup
	for w := 0; w < *c; w++ {
		wg.Add(1)
		go func(w int) {
			defer wg.Done()
			rng := rand.New(rand.NewSource(int64(w) + 1))
			conns := map[string]*conn{}
			var local []time.Duration
			defer func() {
				mu.Lock()
				lats = append(lats, local...)
				mu.Unlock()
				for _, cn := range conns {
					cn.c.Close()
				}
			}()
			for phase.Load() < 2 {
				ti := w % len(ts)
				if len(ts) > 1 {
					ti = rng.Intn(len(ts))
				}
				cn := conns[ts[ti].addr]
				if cn == nil {
					// bounded connect: an unreachable target must not hold wg.Wait (and the bench lock) for the OS connect timeout
					nc, err := (&net.Dialer{Timeout: 5 * time.Second}).Dial("tcp", ts[ti].addr)
					if err != nil {
						if phase.Load() == 1 {
							errc.Add(1)
						}
						time.Sleep(time.Millisecond)
						continue
					}
					nc.(*net.TCPConn).SetNoDelay(true)
					cn = &conn{nc, bufio.NewReaderSize(nc, 8192)}
					conns[ts[ti].addr] = cn
				}
				t0 := time.Now()
				status, err := roundtrip(cn, ts[ti].req)
				if err != nil {
					cn.c.Close()
					delete(conns, ts[ti].addr)
					if phase.Load() == 1 {
						errc.Add(1)
					}
					continue
				}
				if status == *expect {
					all.Add(1)
				}
				if phase.Load() == 1 {
					if status == *expect {
						okc.Add(1)
						local = append(local, time.Since(t0))
					} else {
						bad.Add(1)
					}
				}
			}
		}(w)
	}
	time.Sleep(*warm)
	phase.Store(1)
	t0 := time.Now()
	time.Sleep(*d)
	phase.Store(2)
	el := time.Since(t0).Seconds()
	wg.Wait()
	sort.Slice(lats, func(i, j int) bool { return lats[i] < lats[j] })
	pct := func(p float64) float64 {
		if len(lats) == 0 {
			return 0
		}
		return float64(lats[int(float64(len(lats)-1)*p)].Microseconds()) / 1000
	}
	maxms := 0.0
	if len(lats) > 0 {
		maxms = float64(lats[len(lats)-1].Microseconds()) / 1000
	}
	out := map[string]any{"ok": okc.Load(), "all": all.Load(), "badStatus": bad.Load(), "errors": errc.Load(), "secs": el, "rps": float64(okc.Load()) / el,
		"p50ms": pct(.5), "p95ms": pct(.95), "p99ms": pct(.99), "p999ms": pct(.999), "maxms": maxms, "c": *c, "targets": len(ts)}
	json.NewEncoder(os.Stdout).Encode(out)
}

func roundtrip(cn *conn, req []byte) (int, error) {
	cn.c.SetDeadline(time.Now().Add(15 * time.Second))
	if _, err := cn.c.Write(req); err != nil {
		return 0, err
	}
	line, err := cn.r.ReadString('\n')
	if err != nil {
		return 0, err
	}
	f := strings.Fields(line)
	if len(f) < 2 {
		return 0, io.ErrUnexpectedEOF
	}
	status, _ := strconv.Atoi(f[1])
	cl := -1
	chunked := false
	for {
		h, err := cn.r.ReadString('\n')
		if err != nil {
			return 0, err
		}
		if h == "\r\n" {
			break
		}
		lh := strings.ToLower(h)
		if strings.HasPrefix(lh, "content-length:") {
			cl, _ = strconv.Atoi(strings.TrimSpace(h[15:]))
		} else if strings.HasPrefix(lh, "transfer-encoding:") && strings.Contains(lh, "chunked") {
			chunked = true
		}
	}
	if chunked {
		for {
			sz, err := cn.r.ReadString('\n')
			if err != nil {
				return 0, err
			}
			n, _ := strconv.ParseInt(strings.TrimSpace(sz), 16, 64)
			if _, err := io.CopyN(io.Discard, cn.r, n+2); err != nil {
				return 0, err
			}
			if n == 0 {
				break
			}
		}
	} else if cl > 0 {
		if _, err := io.CopyN(io.Discard, cn.r, int64(cl)); err != nil {
			return 0, err
		}
	}
	return status, nil
}
