package main

import "testing"

// /proc/stat delta math: prev counters sum to 10000 ticks, cur adds
// user 100, nice 50, system 100, idle 600, iowait 50, irq 25, softirq
// 25, steal 50 (total delta 1000). userPercent includes nice (150),
// systemPercent includes irq+softirq+steal (200), iowait counts as
// idle-side (650). So used = 35.0, user = 15.0, system = 20.0,
// idle = 65.0.
func TestLinuxCpuDeltaMath(t *testing.T) {
	prev := &CpuCounters{User: 1000, Nice: 100, System: 500, Idle: 8000, Iowait: 200, Irq: 50, Softirq: 50, Steal: 100}
	cur := &CpuCounters{User: 1100, Nice: 150, System: 600, Idle: 8600, Iowait: 250, Irq: 75, Softirq: 75, Steal: 150}
	used, user, system, idle := linuxCpuPercents(cur, prev, 1000)
	check := func(name string, got *float64, want float64) {
		t.Helper()
		if got == nil || *got != want {
			t.Errorf("%s = %v, want %v", name, got, want)
		}
	}
	check("usedPercent", used, 35.0)
	check("userPercent", user, 15.0)
	check("systemPercent", system, 20.0)
	check("idlePercent", idle, 65.0)

	// No prev counters: percents null, counters still emitted.
	none := buildLinuxCpu(cur, nil, 0, nil, 4)
	if none.UsedPercent != nil || none.UserPercent != nil || none.SystemPercent != nil || none.IdlePercent != nil {
		t.Errorf("no-prev percents = %+v, want all null", none)
	}
	if none.Counters == nil || none.Counters.User != 1100 || none.Counters.Steal != 150 {
		t.Errorf("no-prev counters = %+v, want current counters", none.Counters)
	}
	if none.Cores == nil || *none.Cores != 4 {
		t.Errorf("cores = %v, want 4", none.Cores)
	}
	// Zero elapsed behaves like no prev (rate() rule).
	if u, _, _, _ := linuxCpuPercents(cur, prev, 0); u != nil {
		t.Errorf("zero elapsed used = %v, want null", *u)
	}
}

func TestLinuxCpuBackwardsCountersNull(t *testing.T) {
	prev := &CpuCounters{User: 5000, Nice: 100, System: 500, Idle: 8000, Iowait: 200, Irq: 50, Softirq: 50, Steal: 100}
	cur := &CpuCounters{User: 1100, Nice: 150, System: 600, Idle: 8600, Iowait: 250, Irq: 75, Softirq: 75, Steal: 150}
	if used, user, system, idle := linuxCpuPercents(cur, prev, 1000); used != nil || user != nil || system != nil || idle != nil {
		t.Fatalf("backwards percents = %v/%v/%v/%v, want all null", used, user, system, idle)
	}
	// Identical counters: zero total delta is also null, never NaN.
	if used, _, _, _ := linuxCpuPercents(prev, prev, 1000); used != nil {
		t.Fatalf("zero-delta used = %v, want null", *used)
	}
}

const procStatFixture = `cpu  1100 150 600 8600 250 75 75 150 0 0
cpu0 550 75 300 4300 125 37 37 75 0 0
cpu1 550 75 300 4300 125 38 38 75 0 0
intr 12345
`

func TestParseProcStatCpuFirstLineOnly(t *testing.T) {
	cur, ok := parseProcStatCpu(procStatFixture)
	if !ok || cur.User != 1100 || cur.Nice != 150 || cur.System != 600 || cur.Idle != 8600 || cur.Iowait != 250 || cur.Irq != 75 || cur.Softirq != 75 || cur.Steal != 150 {
		t.Fatalf("parseProcStatCpu = %+v ok=%v", cur, ok)
	}
	prev, ok := parsePrevCpu("1000 100 500 8000 200 50 50 100")
	if !ok || prev.User != 1000 || prev.Steal != 100 {
		t.Fatalf("parsePrevCpu = %+v ok=%v", prev, ok)
	}
	if _, ok := parsePrevCpu("1 2 3"); ok {
		t.Fatal("short prevCpu must not parse")
	}
	if _, ok := parsePrevCpu("1 2 3 4 5 6 7 -1"); ok {
		t.Fatal("negative prevCpu must not parse")
	}
	used, user, system, idle := linuxCpuPercents(cur, prev, 1000)
	if used == nil || *used != 35.0 || *user != 15.0 || *system != 20.0 || *idle != 65.0 {
		t.Fatalf("percents from parsed fixtures = %v/%v/%v/%v", used, user, system, idle)
	}
}

// Synthetic `top -l 2 -s 1 -n 0` output: the FIRST CPU usage line is
// since-boot averages and must be ignored; the second is the 1s window.
const topFixture = `Processes: 512 total, 3 running, 509 sleeping, 1500 threads
2026/12/17 10:00:00
Load Avg: 1.24, 2.34, 3.45
CPU usage: 90.00% user, 5.00% sys, 5.00% idle
SharedLibs: 100M resident, 10M data, 5M code
MemRegions: 100 total, 50M resident
PhysMem: 8192M used (1000M wired), 100M unused
...
Processes: 515 total, 4 running, 511 sleeping, 1510 threads
2026/12/17 10:00:01
Load Avg: 1.24, 2.34, 3.45
CPU usage: 12.34% user, 29.66% sys, 58.01% idle
SharedLibs: 100M resident, 10M data, 5M code
PhysMem: 8200M used (1000M wired), 90M unused
`

func TestParseTopCpuSecondLine(t *testing.T) {
	used, user, system, idle := parseTopCpu(topFixture)
	check := func(name string, got *float64, want float64) {
		t.Helper()
		if got == nil || *got != want {
			t.Errorf("%s = %v, want %v", name, got, want)
		}
	}
	check("usedPercent", used, 42.0) // user + sys of the second line
	check("userPercent", user, 12.3)
	check("systemPercent", system, 29.7)
	check("idlePercent", idle, 58.0)
	// One iteration only: no second line, no percents.
	one := "CPU usage: 10.00% user, 10.00% sys, 80.00% idle\n"
	if u, usr, s, i := parseTopCpu(one); u != nil || usr != nil || s != nil || i != nil {
		t.Fatalf("single-iteration percents = %v/%v/%v/%v, want nulls", u, usr, s, i)
	}
	cpu := buildDarwinCpu(topFixture, "{ 1.23 4.56 7.89 }", "8\n")
	if cpu.Load1 == nil || *cpu.Load1 != 1.23 || *cpu.Load5 != 4.56 || *cpu.Load15 != 7.89 {
		t.Fatalf("darwin loads = %+v", cpu)
	}
	if cpu.Cores == nil || *cpu.Cores != 8 {
		t.Fatalf("darwin cores = %v, want 8", cpu.Cores)
	}
	if cpu.Counters != nil {
		t.Fatalf("darwin counters = %+v, want null", cpu.Counters)
	}
	empty := buildDarwinCpu("", "", "")
	if empty.UsedPercent != nil || empty.Load1 != nil || empty.Cores != nil {
		t.Fatalf("empty darwin cpu = %+v, want null fields", empty)
	}
}
