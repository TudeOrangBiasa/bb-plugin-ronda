package main

// CPU sampling, stateless per call (mirrors lib/memory.ts CPU helpers and
// the swap-cursor pattern): each `sample` spawn reads native OS counters
// once and, when the shim supplies the previous counters plus an elapsed
// window, computes percentages in-binary. No daemon, no stored state.
//
// Formulas (Linux, from the first `cpu` line of /proc/stat):
//
//	userPercent   = 100 * (userDelta + niceDelta) / totalDelta   (nice counts as user, like top/ps)
//	systemPercent = 100 * (systemDelta + irqDelta + softirqDelta + stealDelta) / totalDelta
//	idlePercent   = 100 * (idleDelta + iowaitDelta) / totalDelta (iowait is idle-side, not used)
//	usedPercent   = 100 * (1 - (idleDelta+iowaitDelta)/totalDelta) = userPercent + systemPercent
//	totalDelta    = sum of all eight counter deltas
//
// No previous counters, a non-positive elapsed window, a backwards
// counter, or a zero total delta all yield null percents (the
// memory.ts rate() rule), while the current counters are still emitted
// so the shim can store them for the next call.
//
// Darwin needs no cursor: `top -l 2` prints a second "CPU usage:" line
// computed by top itself over its own 1s window. That costs about 1s
// extra on the remote sample call only (host timeout is 10s).

import (
	"context"
	"math"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"time"
)

// CpuCounters are the eight /proc/stat aggregate fields, in flag order.
type CpuCounters struct {
	User    int64 `json:"user"`
	Nice    int64 `json:"nice"`
	System  int64 `json:"system"`
	Idle    int64 `json:"idle"`
	Iowait  int64 `json:"iowait"`
	Irq     int64 `json:"irq"`
	Softirq int64 `json:"softirq"`
	Steal   int64 `json:"steal"`
}

// CpuSample is the additive `cpu` field of the sample JSON. Percent and
// load fields are null when not computable on this call; counters are
// always present on Linux (when /proc/stat was readable) and null on
// darwin, where top reports percentages directly.
type CpuSample struct {
	UsedPercent   *float64     `json:"usedPercent"`
	UserPercent   *float64     `json:"userPercent"`
	SystemPercent *float64     `json:"systemPercent"`
	IdlePercent   *float64     `json:"idlePercent"`
	Load1         *float64     `json:"load1"`
	Load5         *float64     `json:"load5"`
	Load15        *float64     `json:"load15"`
	Cores         *int         `json:"cores"`
	Counters      *CpuCounters `json:"counters"`
	// Phase 4: iowait share of the same counter-delta window (null when
	// that window is not computable, exactly like the other percents).
	IoWaitPercent *float64 `json:"ioWaitPercent"`
	// Phase 4: mean scaling_cur_freq across online CPUs in MHz (Linux
	// sample assembly sets it in main.go; null on darwin/no source).
	AvgFreqMHz *float64 `json:"avgFreqMHz"`
}

func round1(v float64) float64 { return math.Round(v*10) / 10 }

func floatPtr(v float64) *float64 { p := round1(v); return &p }

// rawFloatPtr keeps load averages at OS precision (1.23, not 1.2).
func rawFloatPtr(v float64) *float64 { return &v }

// parseProcStatCpu reads the first aggregate "cpu" line of /proc/stat
// text. Per-core "cpuN" lines are ignored.
func parseProcStatCpu(text string) (*CpuCounters, bool) {
	for _, line := range strings.Split(text, "\n") {
		f := strings.Fields(line)
		if len(f) < 9 || f[0] != "cpu" {
			continue
		}
		vals := make([]int64, 8)
		ok := true
		for i := 0; i < 8; i++ {
			n, err := strconv.ParseInt(f[i+1], 10, 64)
			if err != nil {
				ok = false
				break
			}
			vals[i] = n
		}
		if !ok {
			return nil, false
		}
		return &CpuCounters{User: vals[0], Nice: vals[1], System: vals[2], Idle: vals[3], Iowait: vals[4], Irq: vals[5], Softirq: vals[6], Steal: vals[7]}, true
	}
	return nil, false
}

// parsePrevCpu parses the --prev-cpu value: eight space-separated
// counters in /proc/stat order (user nice system idle iowait irq
// softirq steal), as emitted in a previous call's cpu.counters.
func parsePrevCpu(s string) (*CpuCounters, bool) {
	f := strings.Fields(strings.TrimSpace(s))
	if len(f) != 8 {
		return nil, false
	}
	vals := make([]int64, 8)
	for i, p := range f {
		n, err := strconv.ParseInt(p, 10, 64)
		if err != nil || n < 0 {
			return nil, false
		}
		vals[i] = n
	}
	return &CpuCounters{User: vals[0], Nice: vals[1], System: vals[2], Idle: vals[3], Iowait: vals[4], Irq: vals[5], Softirq: vals[6], Steal: vals[7]}, true
}

func countersSlice(c *CpuCounters) []int64 {
	return []int64{c.User, c.Nice, c.System, c.Idle, c.Iowait, c.Irq, c.Softirq, c.Steal}
}

// linuxCpuPercents computes the four percents per the formulas in the
// file header. Any backwards counter, zero elapsed, or zero total delta
// yields all nulls.
func linuxCpuPercents(cur, prev *CpuCounters, elapsedMs int64) (used, user, system, idle *float64) {
	if cur == nil || prev == nil || elapsedMs <= 0 {
		return nil, nil, nil, nil
	}
	cs, ps := countersSlice(cur), countersSlice(prev)
	d := make([]int64, 8)
	var total int64
	for i := range cs {
		d[i] = cs[i] - ps[i]
		if d[i] < 0 {
			return nil, nil, nil, nil
		}
		total += d[i]
	}
	if total <= 0 {
		return nil, nil, nil, nil
	}
	t := float64(total)
	userD := float64(d[0] + d[1])
	systemD := float64(d[2] + d[5] + d[6] + d[7])
	idleD := float64(d[3] + d[4])
	return floatPtr(100 * (userD + systemD) / t), floatPtr(100 * userD / t), floatPtr(100 * systemD / t), floatPtr(100 * idleD / t)
}

// linuxIoWaitPercent is the Phase 4 iowait share of the same delta
// window linuxCpuPercents uses: 100*iowaitDelta/totalDelta, null under
// the same guards (no prev, no elapsed, backwards counter, zero total).
func linuxIoWaitPercent(cur, prev *CpuCounters, elapsedMs int64) *float64 {
	if cur == nil || prev == nil || elapsedMs <= 0 {
		return nil
	}
	cs, ps := countersSlice(cur), countersSlice(prev)
	var total int64
	var iowaitDelta int64
	for i := range cs {
		d := cs[i] - ps[i]
		if d < 0 {
			return nil
		}
		total += d
		if i == 4 {
			iowaitDelta = d
		}
	}
	if total <= 0 {
		return nil
	}
	return floatPtr(100 * float64(iowaitDelta) / float64(total))
}

// buildLinuxCpu assembles the cpu field for a Linux sample. load may be
// nil (unreadable /proc/loadavg); its values mirror into load1/5/15.
func buildLinuxCpu(cur, prev *CpuCounters, elapsedMs int64, load *LoadAvg, cores int) *CpuSample {
	used, user, system, idle := linuxCpuPercents(cur, prev, elapsedMs)
	out := &CpuSample{UsedPercent: used, UserPercent: user, SystemPercent: system, IdlePercent: idle, Counters: cur, IoWaitPercent: linuxIoWaitPercent(cur, prev, elapsedMs)}
	if cores > 0 {
		c := cores
		out.Cores = &c
	}
	if load != nil {
		out.Load1, out.Load5, out.Load15 = rawFloatPtr(load.Load1), rawFloatPtr(load.Load5), rawFloatPtr(load.Load15)
	}
	return out
}

var topCpuLineRe = regexp.MustCompile(`CPU usage:\s*([\d.]+)%\s*user,\s*([\d.]+)%\s*sys,\s*([\d.]+)%\s*idle`)

// parseTopCpu parses `top -l 2 -s 1 -n 0` output and returns the
// percents from the SECOND "CPU usage:" line (the first is since-boot
// averages). Returns nils when fewer than two parseable lines exist.
func parseTopCpu(text string) (used, user, system, idle *float64) {
	var matches [][]string
	for _, line := range strings.Split(text, "\n") {
		if m := topCpuLineRe.FindStringSubmatch(line); m != nil {
			matches = append(matches, m)
		}
	}
	if len(matches) < 2 {
		return nil, nil, nil, nil
	}
	m := matches[1]
	u, err1 := strconv.ParseFloat(m[1], 64)
	s, err2 := strconv.ParseFloat(m[2], 64)
	i, err3 := strconv.ParseFloat(m[3], 64)
	if err1 != nil || err2 != nil || err3 != nil {
		return nil, nil, nil, nil
	}
	// top's user figure already includes nice on darwin.
	return floatPtr(u + s), floatPtr(u), floatPtr(s), floatPtr(i)
}

var vmLoadavgRe = regexp.MustCompile(`\{\s*([\d.]+)\s+([\d.]+)\s+([\d.]+)\s*\}`)

// parseVmLoadavg parses sysctl vm.loadavg output: "{ 1.23 4.56 7.89 }".
func parseVmLoadavg(text string) *LoadAvg {
	m := vmLoadavgRe.FindStringSubmatch(text)
	if m == nil {
		return nil
	}
	v := make([]float64, 3)
	for i := 0; i < 3; i++ {
		n, err := strconv.ParseFloat(m[i+1], 64)
		if err != nil {
			return nil
		}
		v[i] = n
	}
	return &LoadAvg{Load1: v[0], Load5: v[1], Load15: v[2]}
}

// parseLogicalCpuText parses `sysctl -n hw.logicalcpu` output.
func parseLogicalCpuText(text string) *int {
	n, err := strconv.Atoi(strings.TrimSpace(text))
	if err != nil || n <= 0 {
		return nil
	}
	return &n
}

// buildDarwinCpu assembles the cpu field from darwin tool texts. Any
// missing or unparseable input leaves just its fields null. Counters
// stay null: darwin has no /proc/stat and top reports percents directly.
func buildDarwinCpu(topText, loadavgText, coresText string) *CpuSample {
	used, user, system, idle := parseTopCpu(topText)
	out := &CpuSample{UsedPercent: used, UserPercent: user, SystemPercent: system, IdlePercent: idle}
	if load := parseVmLoadavg(loadavgText); load != nil {
		out.Load1, out.Load5, out.Load15 = rawFloatPtr(load.Load1), rawFloatPtr(load.Load5), rawFloatPtr(load.Load15)
	}
	out.Cores = parseLogicalCpuText(coresText)
	return out
}

// --- Phase 4: average CPU frequency ---

// parseScalingCurFreqMHz converts one scaling_cur_freq file body
// (kHz) to MHz. Pure.
func parseScalingCurFreqMHz(text string) (float64, bool) {
	khz, err := strconv.ParseFloat(strings.TrimSpace(text), 64)
	if err != nil || khz <= 0 {
		return 0, false
	}
	return khz / 1000, true
}

// parseCpuinfoMHzMHz extracts every "cpu MHz" value from /proc/cpuinfo
// text (already MHz). Pure.
func parseCpuinfoMHzMHz(text string) []float64 {
	var out []float64
	for _, line := range strings.Split(text, "\n") {
		if idx := strings.Index(line, ":"); idx >= 0 && strings.TrimSpace(line[:idx]) == "cpu MHz" {
			if v, err := strconv.ParseFloat(strings.TrimSpace(line[idx+1:]), 64); err == nil && v > 0 {
				out = append(out, v)
			}
		}
	}
	return out
}

// averageFreqMHz is the rounded mean of positive MHz values, or nil.
func averageFreqMHz(values []float64) *float64 {
	var sum float64
	n := 0
	for _, v := range values {
		if v > 0 && !math.IsNaN(v) && !math.IsInf(v, 0) {
			sum += v
			n++
		}
	}
	if n == 0 {
		return nil
	}
	return floatPtr(sum / float64(n))
}

// readAvgFreqMHz averages scaling_cur_freq (kHz) across cpu* dirs under
// sysCpuRoot (e.g. /sys/devices/system/cpu). Falls back to cpuinfo
// "cpu MHz" values when no cpufreq reading exists. Nil otherwise.
func readAvgFreqMHz(sysCpuRoot, cpuinfoPath string) *float64 {
	if entries, err := os.ReadDir(sysCpuRoot); err == nil {
		names := []string{}
		for _, e := range entries {
			if strings.HasPrefix(e.Name(), "cpu") {
				names = append(names, e.Name())
			}
		}
		sort.Strings(names)
		var values []float64
		for _, name := range names {
			raw, err := os.ReadFile(filepath.Join(sysCpuRoot, name, "cpufreq", "scaling_cur_freq"))
			if err != nil {
				continue
			}
			if mhz, ok := parseScalingCurFreqMHz(string(raw)); ok {
				values = append(values, mhz)
			}
		}
		if avg := averageFreqMHz(values); avg != nil {
			return avg
		}
	}
	if data, err := os.ReadFile(cpuinfoPath); err == nil {
		return averageFreqMHz(parseCpuinfoMHzMHz(string(data)))
	}
	return nil
}

// execDarwinTool runs a darwin system tool with a timeout, returning ""
// on any failure. CPU reads use it so a missing/slow `top` degrades to
// null percents instead of failing the memory sample.
func execDarwinTool(name string, timeout time.Duration, args ...string) string {
	ctx, cancel := context.WithTimeout(context.Background(), timeout)
	defer cancel()
	out, err := exec.CommandContext(ctx, name, args...).Output()
	if err != nil {
		return ""
	}
	return string(out)
}
