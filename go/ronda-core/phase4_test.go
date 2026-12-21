package main

// Phase 4 parsers and pure math: instant CPU snapshots, cgroup
// container ids, deleted-exe suffix, disk percent, fan selection,
// cpufreq averaging, iowait share, and grouping aggregation.

import (
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestInstantCpuMath(t *testing.T) {
	// 25 ticks in 0.25s at 100 ticks/s = 100% of one core.
	if v := instantCpuPercentFromTicks(100, 125, 0.25); v == nil || *v != 100 {
		t.Fatalf("25 ticks/0.25s = %v, want 100", v)
	}
	// 1 tick in 1s = 1%.
	if v := instantCpuPercentFromTicks(0, 1, 1); v == nil || *v != 1 {
		t.Fatalf("1 tick/1s = %v, want 1", v)
	}
	// Idle process: real 0, not nil.
	if v := instantCpuPercentFromTicks(50, 50, 0.25); v == nil || *v != 0 {
		t.Fatalf("idle = %v, want pointer to 0", v)
	}
	// Guards: zero/negative elapsed and backwards ticks are nil.
	if v := instantCpuPercentFromTicks(0, 10, 0); v != nil {
		t.Fatalf("zero elapsed = %v, want nil", *v)
	}
	if v := instantCpuPercentFromTicks(0, 10, -1); v != nil {
		t.Fatalf("negative elapsed = %v, want nil", *v)
	}
	if v := instantCpuPercentFromTicks(100, 90, 1); v != nil {
		t.Fatalf("backwards ticks = %v, want nil", *v)
	}
}

func TestComputeInstantCpuPidsMissingPid(t *testing.T) {
	first := map[int]int64{10: 100, 20: 200, 30: 300}
	second := map[int]int64{10: 110, 30: 300} // 20 vanished, 40 is new
	got := computeInstantCpuPids(first, second, 1)
	// 10 ticks over 1s at 100Hz = 10%; 30 idle = 0 (present).
	if got[10] == nil || *got[10] != 10 {
		t.Fatalf("pid10 = %v, want 10", got[10])
	}
	if got[30] == nil || *got[30] != 0 {
		t.Fatalf("pid30 = %v, want 0", got[30])
	}
	if _, ok := got[20]; ok {
		t.Fatalf("pid20 missing from second snapshot must be absent, got %v", got[20])
	}
	if _, ok := got[40]; ok {
		t.Fatalf("pid40 only in second snapshot must be absent, got %v", got[40])
	}
	if got := computeInstantCpuPids(first, second, 0); len(got) != 0 {
		t.Fatalf("zero elapsed must yield no instants, got %v", got)
	}
}

func TestParseContainerIDShortFixtures(t *testing.T) {
	id64 := strings.Repeat("ab12", 16) // 64 hex chars
	// cgroup v2 systemd scope form.
	scope := "0::/system.slice/docker-" + id64 + ".scope\n"
	if got := parseContainerIDShort(scope); got == nil || *got != id64[:12] {
		t.Fatalf("scope form = %v, want %s", got, id64[:12])
	}
	// cgroup v2 path form docker/<id>.
	pathForm := "0::/system.slice/docker/" + id64 + "\n"
	if got := parseContainerIDShort(pathForm); got == nil || *got != id64[:12] {
		t.Fatalf("path form = %v, want %s", got, id64[:12])
	}
	// cgroup v1 style line with docker- prefix.
	v1 := "12:devices:/docker/" + id64 + "\n"
	if got := parseContainerIDShort(v1); got == nil || *got != id64[:12] {
		t.Fatalf("v1 form = %v, want %s", got, id64[:12])
	}
	// First match wins when a later line carries a different id.
	other := strings.Repeat("cd34", 16)
	multi := "0::/docker/" + id64 + "\n0::/docker/" + other + "\n"
	if got := parseContainerIDShort(multi); got == nil || *got != id64[:12] {
		t.Fatalf("first match = %v, want %s", got, id64[:12])
	}
	// No container, short id, and non-hex are all nil.
	for _, text := range []string{
		"0::/user.slice/user-1000.slice/session-3.scope\n",
		"0::/docker/abc123\n",
		"0::/docker/" + strings.Repeat("zz", 32) + "\n",
		"",
	} {
		if got := parseContainerIDShort(text); got != nil {
			t.Fatalf("parseContainerIDShort(%q) = %v, want nil", text, *got)
		}
	}
}

func TestIsDeletedExeTarget(t *testing.T) {
	if !isDeletedExeTarget("/usr/bin/node (deleted)") {
		t.Fatal("deleted suffix must be true")
	}
	if isDeletedExeTarget("/usr/bin/node") {
		t.Fatal("plain path must be false")
	}
	if isDeletedExeTarget("/path/(deleted) binary") {
		t.Fatal("deleted not at end must be false")
	}
	if isDeletedExeTarget("") {
		t.Fatal("empty must be false")
	}
}

func TestDiskUsePercentMath(t *testing.T) {
	// 250 of 1000 free -> 75% used.
	if v := diskUsePercent(1000, 250); v == nil || *v != 75 {
		t.Fatalf("75%% case = %v", v)
	}
	if v := diskUsePercent(1000, 1000); v == nil || *v != 0 {
		t.Fatalf("all free = %v, want 0", v)
	}
	if v := diskUsePercent(1000, 0); v == nil || *v != 100 {
		t.Fatalf("none free = %v, want 100", v)
	}
	// Guards: zero/negative total is nil, free above total clamps to 0% used.
	if v := diskUsePercent(0, 0); v != nil {
		t.Fatalf("zero total = %v, want nil", *v)
	}
	if v := diskUsePercent(-5, 0); v != nil {
		t.Fatalf("negative total = %v, want nil", *v)
	}
	if v := diskUsePercent(1000, 1500); v == nil || *v != 0 {
		t.Fatalf("free>total = %v, want 0", v)
	}
}

func TestReadDisksWithSkipsMissing(t *testing.T) {
	fn := func(path string) (int64, int64, error) {
		if path == "/" {
			return 2000, 500, nil
		}
		return 0, 0, errors.New("no such mount")
	}
	got := readDisksWith([]string{"/", "/mnt/storage"}, fn)
	if len(got) != 1 || got[0].Path != "/" || got[0].UsePercent == nil || *got[0].UsePercent != 75 {
		t.Fatalf("readDisksWith = %+v, want one / entry at 75", got)
	}
	if got := readDisksWith([]string{"/nope"}, fn); len(got) != 0 {
		t.Fatalf("all missing = %+v, want empty", got)
	}
}

func TestSelectFanRpmFirstDeviceFirstFan(t *testing.T) {
	devices := []hwmonDevice{
		{name: "nvme"},
		{name: "nct6775", fans: []int64{1200, 900}},
		{name: "it87", fans: []int64{2000}},
	}
	if v := selectFanRpm(devices); v == nil || *v != 1200 {
		t.Fatalf("fan = %v, want 1200 (first device with fans, first fan)", v)
	}
	if v := selectFanRpm([]hwmonDevice{{name: "x"}}); v != nil {
		t.Fatalf("fanless = %v, want nil", *v)
	}
}

func TestReadHwmonFanFromFixtureTree(t *testing.T) {
	root := t.TempDir()
	// One device with a temp sensor and fan inputs; a fanless device first.
	writeHwmonDevice(t, root, "hwmon0", "nvme", map[int][2]string{1: {"Composite", "31000"}})
	d := filepath.Join(root, "hwmon1")
	if err := os.MkdirAll(d, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(d, "name"), []byte("nct6775\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(d, "fan1_input"), []byte("1450\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(d, "fan2_input"), []byte("garbage\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	got := readHwmonTemp(root)
	if got.FanRpm == nil || *got.FanRpm != 1450 {
		t.Fatalf("fanRpm = %v, want 1450", got.FanRpm)
	}
}

func TestAvgFreqMHzParsersAndAverage(t *testing.T) {
	if v, ok := parseScalingCurFreqMHz("3600000\n"); !ok || v != 3600 {
		t.Fatalf("scaling_cur_freq = %v ok=%v, want 3600", v, ok)
	}
	if _, ok := parseScalingCurFreqMHz("garbage"); ok {
		t.Fatal("garbage scaling_cur_freq must not parse")
	}
	cpuinfo := "model name\t: CPU\ncpu MHz\t\t: 2400.000\ncpu MHz\t\t: 3600.000\n"
	values := parseCpuinfoMHzMHz(cpuinfo)
	if len(values) != 2 || values[0] != 2400 || values[1] != 3600 {
		t.Fatalf("cpuinfo MHz = %v", values)
	}
	if avg := averageFreqMHz(values); avg == nil || *avg != 3000 {
		t.Fatalf("average = %v, want 3000", avg)
	}
	if avg := averageFreqMHz(nil); avg != nil {
		t.Fatalf("empty average = %v, want nil", *avg)
	}
	if avg := averageFreqMHz([]float64{0, -1}); avg != nil {
		t.Fatalf("non-positive average = %v, want nil", *avg)
	}
}

func TestReadAvgFreqMHzCpufreqThenCpuinfoFallback(t *testing.T) {
	root := t.TempDir()
	for cpu, khz := range map[string]string{"cpu0": "2400000", "cpu1": "3600000", "cpu2": "bad"} {
		dir := filepath.Join(root, cpu, "cpufreq")
		if err := os.MkdirAll(dir, 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(dir, "scaling_cur_freq"), []byte(khz+"\n"), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	if avg := readAvgFreqMHz(root, ""); avg == nil || *avg != 3000 {
		t.Fatalf("cpufreq average = %v, want 3000 (bad cpu skipped)", avg)
	}
	// No cpufreq anywhere: cpuinfo fallback.
	emptyRoot := t.TempDir()
	cpuinfo := filepath.Join(t.TempDir(), "cpuinfo")
	if err := os.WriteFile(cpuinfo, []byte("cpu MHz : 2000.000\ncpu MHz : 4000.000\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if avg := readAvgFreqMHz(emptyRoot, cpuinfo); avg == nil || *avg != 3000 {
		t.Fatalf("cpuinfo fallback average = %v, want 3000", avg)
	}
	if avg := readAvgFreqMHz(emptyRoot, filepath.Join(emptyRoot, "nope")); avg != nil {
		t.Fatalf("no source average = %v, want nil", *avg)
	}
}

func TestLinuxIoWaitPercent(t *testing.T) {
	prev := &CpuCounters{User: 1000, Nice: 100, System: 500, Idle: 8000, Iowait: 200, Irq: 50, Softirq: 50, Steal: 100}
	cur := &CpuCounters{User: 1100, Nice: 150, System: 600, Idle: 8600, Iowait: 250, Irq: 75, Softirq: 75, Steal: 150}
	// Total delta 1000, iowait delta 50 -> 5.0%.
	if v := linuxIoWaitPercent(cur, prev, 1000); v == nil || *v != 5 {
		t.Fatalf("iowait = %v, want 5", v)
	}
	sample := buildLinuxCpu(cur, prev, 1000, nil, 4)
	if sample.IoWaitPercent == nil || *sample.IoWaitPercent != 5 {
		t.Fatalf("buildLinuxCpu iowait = %v, want 5", sample.IoWaitPercent)
	}
	// Same guards as the other percents.
	if v := linuxIoWaitPercent(cur, nil, 1000); v != nil {
		t.Fatalf("no prev iowait = %v, want nil", *v)
	}
	if v := linuxIoWaitPercent(cur, prev, 0); v != nil {
		t.Fatalf("zero elapsed iowait = %v, want nil", *v)
	}
	backwards := &CpuCounters{User: 9999, Nice: 100, System: 500, Idle: 8000, Iowait: 200, Irq: 50, Softirq: 50, Steal: 100}
	if v := linuxIoWaitPercent(prev, backwards, 1000); v != nil {
		t.Fatalf("backwards iowait = %v, want nil", *v)
	}
}

func TestGroupInstantAndDeletedAggregation(t *testing.T) {
	instant := func(v float64) *float64 { return &v }
	rows := []ProcessRow{
		{PID: 5000, PPID: 1, RSSBytes: 400 * 1024 * 1024, AgeSeconds: 10, CPUPercent: 2, User: "u", Command: "srv", Name: "srv", Kind: KindOther, InstantCPUPercent: instant(30.5)},
		{PID: 5001, PPID: 5000, RSSBytes: 10, AgeSeconds: 9, CPUPercent: 1, User: "u", Command: "child", Name: "child", Kind: KindOther},
		{PID: 5002, PPID: 1, RSSBytes: 400 * 1024 * 1024, AgeSeconds: 10, CPUPercent: 3, User: "u", Command: "srv2", Name: "srv2", Kind: KindOther, DeletedExe: true},
	}
	got := computeGroup(rows, nil, nil)
	c1 := consumerByID(got.Consumers, "pid:5000")
	if c1 == nil || c1.InstantCPUPercent == nil || *c1.InstantCPUPercent != 30.5 {
		t.Fatalf("mixed present/absent instant = %+v, want sum-of-present 30.5", c1)
	}
	if c1.DeletedExe {
		t.Fatalf("pid:5000 deletedExe = true, want false")
	}
	c2 := consumerByID(got.Consumers, "pid:5002")
	if c2 == nil || c2.InstantCPUPercent != nil {
		t.Fatalf("no-member-instant consumer = %+v, want null instant", c2)
	}
	if !c2.DeletedExe {
		t.Fatalf("pid:5002 deletedExe = false, want any-member true")
	}
	if !strings.Contains(c2.Detail, " (deleted exe)") {
		t.Fatalf("pid:5002 detail = %q, want deleted suffix", c2.Detail)
	}
}

func TestGroupShimContainerDetail(t *testing.T) {
	cid := "abc123def456"
	rows := []ProcessRow{
		{PID: 6000, PPID: 1, RSSBytes: 400 * 1024 * 1024, AgeSeconds: 10, CPUPercent: 1, User: "u",
			Command: "/usr/bin/containerd-shim-runc-v2 -namespace moby -id x", Name: "containerd-shim-runc-v2",
			Kind: KindContainer, ContainerIDShort: &cid},
		{PID: 6001, PPID: 6000, RSSBytes: 10, AgeSeconds: 9, CPUPercent: 0, User: "u",
			Command: "/app/server", Name: "server", Kind: KindContainer, ContainerIDShort: &cid},
	}
	got := computeGroup(rows, nil, nil)
	c := consumerByID(got.Consumers, "pid:6000")
	if c == nil {
		t.Fatalf("shim consumer missing in %+v", got.Consumers)
	}
	if !strings.Contains(c.Detail, "· "+cid) {
		t.Fatalf("shim detail = %q, want · %s suffix", c.Detail, cid)
	}
	// Non-shim group with one distinct id also gets the suffix.
	rows2 := []ProcessRow{
		{PID: 6100, PPID: 1, RSSBytes: 400 * 1024 * 1024, AgeSeconds: 10, CPUPercent: 1, User: "u",
			Command: "myapp", Name: "myapp", Kind: KindOther, ContainerIDShort: &cid},
	}
	got2 := computeGroup(rows2, nil, nil)
	if c2 := consumerByID(got2.Consumers, "pid:6100"); c2 == nil || !strings.Contains(c2.Detail, "· "+cid) {
		t.Fatalf("sole-container detail = %+v, want suffix", c2)
	}
	// Two ids, no majority: no suffix.
	other := "fff000fff000"
	rows3 := []ProcessRow{
		{PID: 6200, PPID: 1, RSSBytes: 400 * 1024 * 1024, AgeSeconds: 10, CPUPercent: 1, User: "u",
			Command: "myapp", Name: "myapp", Kind: KindOther, ContainerIDShort: &cid},
		{PID: 6201, PPID: 6200, RSSBytes: 10, AgeSeconds: 9, CPUPercent: 0, User: "u",
			Command: "child", Name: "child", Kind: KindOther, ContainerIDShort: &other},
	}
	got3 := computeGroup(rows3, nil, nil)
	if c3 := consumerByID(got3.Consumers, "pid:6200"); c3 == nil || strings.Contains(c3.Detail, "· ") && strings.Contains(c3.Detail, cid) {
		t.Fatalf("tied-container detail = %+v, want no container suffix", c3)
	}
}
