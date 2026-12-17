package main

// Open-loop additions for the release benchmark (ramp open mode and the soak): fixed-schedule arrivals at -rate N/s,
// a bounded queue (-queue, default 100000; arrivals that find it full are dropped), latency counted from each arrival's
// scheduled time, and optional interval lines (-interval 60s) before the summary line. The closed-loop path in main.go
// keeps its exact slice; this path uses a log-spaced histogram so an hour of requests stays a few dozen KiB, under 1% error.

import (
	"bufio"
	"encoding/json"
	"math"
	"math/rand"
	"net"
	"os"
	"sync"
	"sync/atomic"
	"time"
)

type openResult struct {
	Ok           int64   `json:"ok"`
	All          int64   `json:"all"`
	Bad          int64   `json:"badStatus"`
	Errors       int64   `json:"errors"`
	Dropped      int64   `json:"dropped"`
	Offered      int64   `json:"offered"`
	Secs         float64 `json:"secs"`
	Rps          float64 `json:"rps"`
	P50          float64 `json:"p50ms"`
	P95          float64 `json:"p95ms"`
	P99          float64 `json:"p99ms"`
	P999         float64 `json:"p999ms"`
	Max          float64 `json:"maxms"`
	C            int     `json:"c"`
	Targets      int     `json:"targets"`
	Interval     int     `json:"interval,omitempty"`
	T            float64 `json:"t,omitempty"`
	IntervalSecs float64 `json:"intervalSecs,omitempty"`
}

const (
	histMinMs = 0.001
	histMaxMs = 100000.0
	histRatio = 1.01
)

var histLogRatio = math.Log(histRatio)

type hist struct {
	buckets [1900]int64
	upper   [1900]float64
	max     float64
	n       int64
}

func newHist() *hist {
	h := &hist{}
	v := histMinMs
	for i := range h.buckets {
		v *= histRatio
		if v > histMaxMs {
			v = histMaxMs
		}
		h.upper[i] = v
	}
	return h
}

func (h *hist) add(ms float64) {
	if ms < 0 || math.IsNaN(ms) {
		ms = 0
	}
	if ms > h.max {
		h.max = ms
	}
	i := 0
	if ms > histMinMs {
		i = int(math.Ceil(math.Log(ms/histMinMs) / histLogRatio))
	}
	if i < 0 {
		i = 0
	}
	if i >= len(h.buckets) {
		i = len(h.buckets) - 1
	}
	h.buckets[i]++
	h.n++
}

func (h *hist) reset() {
	for i := range h.buckets {
		h.buckets[i] = 0
	}
	h.max = 0
	h.n = 0
}

func (h *hist) pct(p float64) float64 {
	if h.n == 0 {
		return 0
	}
	rank := int64(math.Ceil(float64(h.n) * p))
	if rank < 1 {
		rank = 1
	}
	var seen int64
	for i, c := range h.buckets {
		seen += c
		if seen >= rank {
			return h.upper[i]
		}
	}
	return h.max
}

func (h *hist) snapshot() (p50, p95, p99, p999, mx float64) {
	return h.pct(.5), h.pct(.95), h.pct(.99), h.pct(.999), h.max
}

type phaseCounters struct {
	ok, bad, errors, dropped, offered int64
	mu                                sync.Mutex
	h                                 *hist
	allHist                           *hist // when set, every latency is also kept for the overall summary across interval windows
}

func (p *phaseCounters) addLatency(ms float64) {
	p.mu.Lock()
	p.h.add(ms)
	if p.allHist != nil {
		p.allHist.add(ms)
	}
	p.mu.Unlock()
}

func (p *phaseCounters) snapshot(secs float64, interval, c, targets int) openResult {
	p.mu.Lock()
	ok := atomic.LoadInt64(&p.ok)
	bad := atomic.LoadInt64(&p.bad)
	errors := atomic.LoadInt64(&p.errors)
	dropped := atomic.LoadInt64(&p.dropped)
	offered := atomic.LoadInt64(&p.offered)
	p50, p95, p99, p999, mx := p.h.snapshot()
	p.h.reset()
	p.mu.Unlock()
	el := secs
	if el <= 0 {
		el = 1e-9
	}
	return openResult{
		Ok: ok, All: ok + bad, Bad: bad, Errors: errors, Dropped: dropped, Offered: offered,
		Secs: secs, Rps: float64(ok) / el,
		P50: p50, P95: p95, P99: p99, P999: p999, Max: mx,
		C: c, Targets: targets, Interval: interval,
	}
}

// runOpenPhase schedules rate arrivals per second for duration, with a pool of c workers and a bounded queue.
func runOpenPhase(ts []target, c, rate, queue int, duration time.Duration, expect int) openResult {
	if queue < 1 {
		queue = 1
	}
	p := &phaseCounters{h: newHist()}
	arrivals := make(chan time.Time, queue)
	var wg sync.WaitGroup
	for w := 0; w < c; w++ {
		wg.Add(1)
		go func(w int) {
			defer wg.Done()
			rng := rand.New(rand.NewSource(int64(w) + 1))
			conns := map[string]*conn{}
			defer func() {
				for _, cn := range conns {
					cn.c.Close()
				}
			}()
			for scheduled := range arrivals {
				ti := w % len(ts)
				if len(ts) > 1 {
					ti = rng.Intn(len(ts))
				}
				cn := conns[ts[ti].addr]
				if cn == nil {
					nc, err := (&net.Dialer{Timeout: 5 * time.Second}).Dial("tcp", ts[ti].addr)
					if err != nil {
						atomic.AddInt64(&p.errors, 1)
						time.Sleep(time.Millisecond)
						continue
					}
					if tcp, ok := nc.(*net.TCPConn); ok {
						tcp.SetNoDelay(true)
					}
					cn = &conn{nc, bufio.NewReaderSize(nc, 8192)}
					conns[ts[ti].addr] = cn
				}
				status, err := roundtrip(cn, ts[ti].req)
				if err != nil {
					cn.c.Close()
					delete(conns, ts[ti].addr)
					atomic.AddInt64(&p.errors, 1)
					continue
				}
				lat := float64(time.Since(scheduled).Microseconds()) / 1000
				if status == expect {
					atomic.AddInt64(&p.ok, 1)
					p.addLatency(lat)
				} else {
					atomic.AddInt64(&p.bad, 1)
				}
			}
		}(w)
	}
	start := time.Now()
	// Producer: one arrival per 1/rate, timed to the schedule. Non-blocking queue send counts drops.
	n := int(math.Round(duration.Seconds() * float64(rate)))
	stepNs := float64(time.Second) / float64(rate)
	for i := 0; i < n; i++ {
		at := start.Add(time.Duration(float64(i) * stepNs))
		if d := time.Until(at); d > 0 {
			time.Sleep(d)
		}
		atomic.AddInt64(&p.offered, 1)
		select {
		case arrivals <- at:
		default:
			atomic.AddInt64(&p.dropped, 1)
		}
	}
	close(arrivals)
	wg.Wait()
	return p.snapshot(duration.Seconds(), 0, c, len(ts))
}

// runOpen runs a warm open-loop phase then a measured one, optionally emitting an interval line per window.
func runOpen(ts []target, c, rate, queue int, duration, warm, interval time.Duration, expect int) openResult {
	if warm > 0 {
		runOpenPhase(ts, c, rate, queue, warm, expect)
	}
	if interval <= 0 {
		return runOpenPhase(ts, c, rate, queue, duration, expect)
	}
	// Windowed measured phase: same workers/schedule as runOpenPhase, with a ticker snapshotting counters.
	if queue < 1 {
		queue = 1
	}
	p := &phaseCounters{h: newHist(), allHist: newHist()}
	arrivals := make(chan time.Time, queue)
	var wg sync.WaitGroup
	for w := 0; w < c; w++ {
		wg.Add(1)
		go func(w int) {
			defer wg.Done()
			rng := rand.New(rand.NewSource(int64(w) + 1))
			conns := map[string]*conn{}
			defer func() {
				for _, cn := range conns {
					cn.c.Close()
				}
			}()
			for scheduled := range arrivals {
				ti := w % len(ts)
				if len(ts) > 1 {
					ti = rng.Intn(len(ts))
				}
				cn := conns[ts[ti].addr]
				if cn == nil {
					nc, err := (&net.Dialer{Timeout: 5 * time.Second}).Dial("tcp", ts[ti].addr)
					if err != nil {
						atomic.AddInt64(&p.errors, 1)
						time.Sleep(time.Millisecond)
						continue
					}
					if tcp, ok := nc.(*net.TCPConn); ok {
						tcp.SetNoDelay(true)
					}
					cn = &conn{nc, bufio.NewReaderSize(nc, 8192)}
					conns[ts[ti].addr] = cn
				}
				status, err := roundtrip(cn, ts[ti].req)
				if err != nil {
					cn.c.Close()
					delete(conns, ts[ti].addr)
					atomic.AddInt64(&p.errors, 1)
					continue
				}
				lat := float64(time.Since(scheduled).Microseconds()) / 1000
				if status == expect {
					atomic.AddInt64(&p.ok, 1)
					p.addLatency(lat)
				} else {
					atomic.AddInt64(&p.bad, 1)
				}
			}
		}(w)
	}
	start := time.Now()
	n := int(math.Round(duration.Seconds() * float64(rate)))
	stepNs := float64(time.Second) / float64(rate)
	var enc = json.NewEncoder(os.Stdout)
	var encMu sync.Mutex
	var total openResult
	emit := func(idx int, secs float64) {
		res := p.snapshot(secs, idx, c, len(ts))
		total.Ok += res.Ok
		total.All += res.All
		total.Bad += res.Bad
		total.Errors += res.Errors
		total.Dropped += res.Dropped
		total.Offered += res.Offered
		res.T = math.Round(time.Since(start).Seconds()*10) / 10
		res.IntervalSecs = secs
		atomic.StoreInt64(&p.ok, 0)
		atomic.StoreInt64(&p.bad, 0)
		atomic.StoreInt64(&p.errors, 0)
		atomic.StoreInt64(&p.dropped, 0)
		atomic.StoreInt64(&p.offered, 0)
		encMu.Lock()
		enc.Encode(res)
		encMu.Unlock()
	}
	stopTicker := make(chan struct{})
	tickerDone := make(chan struct{})
	go func() {
		defer close(tickerDone)
		t := time.NewTicker(interval)
		defer t.Stop()
		idx := 0
		for {
			select {
			case <-stopTicker:
				return
			case <-t.C:
				idx++
				emit(idx, interval.Seconds())
			}
		}
	}()
	for i := 0; i < n; i++ {
		at := start.Add(time.Duration(float64(i) * stepNs))
		if d := time.Until(at); d > 0 {
			time.Sleep(d)
		}
		atomic.AddInt64(&p.offered, 1)
		select {
		case arrivals <- at:
		default:
			atomic.AddInt64(&p.dropped, 1)
		}
	}
	close(arrivals)
	wg.Wait()
	close(stopTicker)
	<-tickerDone
	final := p.snapshot(duration.Seconds(), 0, c, len(ts))
	total.Ok += final.Ok
	total.All += final.All
	total.Bad += final.Bad
	total.Errors += final.Errors
	total.Dropped += final.Dropped
	total.Offered += final.Offered
	total.Secs = duration.Seconds()
	if total.Secs > 0 {
		total.Rps = float64(total.Ok) / total.Secs
	}
	p.mu.Lock()
	total.P50, total.P95, total.P99, total.P999, total.Max = p.allHist.snapshot()
	p.mu.Unlock()
	total.C = c
	total.Targets = len(ts)
	return total
}
