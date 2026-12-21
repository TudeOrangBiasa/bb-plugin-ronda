package main

// Temperature parsers: hwmon selection over a fixture tree and pmset
// thermal parsing. Mirrors lib/memory.ts parseHwmonSensors /
// parsePmsetTherm (pinned in test/attribution-dashboard.test.mjs).

import (
	"os"
	"path/filepath"
	"testing"
)

func writeHwmonDevice(t *testing.T, root, dir, name string, sensors map[int][2]string) {
	t.Helper()
	d := filepath.Join(root, dir)
	if err := os.MkdirAll(d, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(d, "name"), []byte(name+"\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	for i, s := range sensors {
		if s[0] != "" {
			if err := os.WriteFile(filepath.Join(d, "temp"+itoa(i)+"_label"), []byte(s[0]+"\n"), 0o644); err != nil {
				t.Fatal(err)
			}
		}
		if err := os.WriteFile(filepath.Join(d, "temp"+itoa(i)+"_input"), []byte(s[1]+"\n"), 0o644); err != nil {
			t.Fatal(err)
		}
	}
}

func itoa(i int) string {
	if i < 10 {
		return string(rune('0' + i))
	}
	return string(rune('0'+i/10)) + string(rune('0'+i%10))
}

func TestReadHwmonTempPrefersK10tempTctl(t *testing.T) {
	root := t.TempDir()
	// coretemp sorts first by directory but k10temp Tctl must win.
	writeHwmonDevice(t, root, "hwmon0", "coretemp", map[int][2]string{1: {"Package id 0", "55000"}})
	writeHwmonDevice(t, root, "hwmon1", "k10temp", map[int][2]string{
		1: {"Tctl", "66300"},
		2: {"Tdie", "60000"},
	})
	writeHwmonDevice(t, root, "hwmon2", "amdgpu", map[int][2]string{1: {"edge", "50000"}})
	writeHwmonDevice(t, root, "hwmon3", "nvme", map[int][2]string{1: {"Composite", "31850"}})

	got := readHwmonTemp(root)
	if got.CpuCelsius == nil || *got.CpuCelsius != 66.3 {
		t.Fatalf("cpuCelsius = %v, want 66.3", got.CpuCelsius)
	}
	if got.GpuCelsius == nil || *got.GpuCelsius != 50.0 {
		t.Fatalf("gpuCelsius = %v, want 50.0", got.GpuCelsius)
	}
	if got.Source == nil || *got.Source != "k10temp Tctl" {
		t.Fatalf("source = %v, want k10temp Tctl", got.Source)
	}
}

func TestReadHwmonTempFallbackAndNulls(t *testing.T) {
	root := t.TempDir()
	writeHwmonDevice(t, root, "hwmon0", "coretemp", map[int][2]string{1: {"Core 0", "48000"}})
	got := readHwmonTemp(root)
	if got.CpuCelsius == nil || *got.CpuCelsius != 48.0 {
		t.Fatalf("fallback cpuCelsius = %v, want 48.0", got.CpuCelsius)
	}
	if got.Source == nil || *got.Source != "coretemp Core 0" {
		t.Fatalf("fallback source = %v, want coretemp Core 0", got.Source)
	}

	empty := t.TempDir()
	writeHwmonDevice(t, empty, "hwmon0", "nvme", map[int][2]string{1: {"Composite", "31000"}})
	nul := readHwmonTemp(empty)
	if nul.CpuCelsius != nil || nul.GpuCelsius != nil || nul.Source != nil {
		t.Fatalf("no-cpu-sensor temp = %+v, want all null", nul)
	}
	missing := readHwmonTemp(filepath.Join(empty, "nope"))
	if missing.CpuCelsius != nil || missing.Source != nil {
		t.Fatalf("missing root temp = %+v, want nulls", missing)
	}
}

func writeDrmCard(t *testing.T, root, card, gpuBusy, vcnBusy string) {
	t.Helper()
	d := filepath.Join(root, card, "device")
	if err := os.MkdirAll(d, 0o755); err != nil {
		t.Fatal(err)
	}
	if gpuBusy != "" {
		if err := os.WriteFile(filepath.Join(d, "gpu_busy_percent"), []byte(gpuBusy+"\n"), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	if vcnBusy != "" {
		if err := os.WriteFile(filepath.Join(d, "vcn_busy_percent"), []byte(vcnBusy+"\n"), 0o644); err != nil {
			t.Fatal(err)
		}
	}
}

func TestReadDrmBusyParsesFixtureCard(t *testing.T) {
	root := t.TempDir()
	writeDrmCard(t, root, "card1", "37", "12")
	gpu, vcn := readDrmBusy(root)
	if gpu == nil || *gpu != 37 {
		t.Fatalf("gpuBusyPercent = %v, want 37", gpu)
	}
	if vcn == nil || *vcn != 12 {
		t.Fatalf("vcnBusyPercent = %v, want 12", vcn)
	}
	// Busy fills even when hwmon has no sensors at all.
	got := withDrmBusy(readHwmonTemp(filepath.Join(root, "no-hwmon")), root)
	if got.CpuCelsius != nil || got.GpuCelsius != nil {
		t.Fatalf("hwmon without sensors = %+v, want null temps", got)
	}
	if got.GpuBusyPercent == nil || *got.GpuBusyPercent != 37 || got.VcnBusyPercent == nil || *got.VcnBusyPercent != 12 {
		t.Fatalf("withDrmBusy busy = %v/%v, want 37/12", got.GpuBusyPercent, got.VcnBusyPercent)
	}
}

func TestReadDrmBusyMissingFilesYieldNulls(t *testing.T) {
	root := t.TempDir()
	writeDrmCard(t, root, "card1", "", "")
	gpu, vcn := readDrmBusy(root)
	if gpu != nil || vcn != nil {
		t.Fatalf("missing files busy = %v/%v, want null/null", gpu, vcn)
	}
	gpu, vcn = readDrmBusy(filepath.Join(root, "nope"))
	if gpu != nil || vcn != nil {
		t.Fatalf("missing root busy = %v/%v, want null/null", gpu, vcn)
	}
}

func TestReadDrmBusyGarbageAndOutOfRangeYieldNulls(t *testing.T) {
	root := t.TempDir()
	writeDrmCard(t, root, "card1", "not-a-number", "150")
	gpu, vcn := readDrmBusy(root)
	if gpu != nil || vcn != nil {
		t.Fatalf("garbage/out-of-range busy = %v/%v, want null/null", gpu, vcn)
	}
	// A later sorted card with valid values wins over an earlier garbage one.
	writeDrmCard(t, root, "card2", "44", "9")
	gpu, vcn = readDrmBusy(root)
	if gpu == nil || *gpu != 44 || vcn == nil || *vcn != 9 {
		t.Fatalf("second-card busy = %v/%v, want 44/9", gpu, vcn)
	}
}

func TestParsePmsetTherm(t *testing.T) {
	got := parsePmsetTherm("Note: ...\nThermal Pressure: nominal\nCPU_Speed_Limit: 100\n")
	if got.CpuCelsius != nil || got.GpuCelsius != nil {
		t.Fatalf("darwin cpu/gpu = %v/%v, want nulls", got.CpuCelsius, got.GpuCelsius)
	}
	if got.GpuBusyPercent != nil || got.VcnBusyPercent != nil {
		t.Fatalf("darwin busy = %v/%v, want absent/nulls", got.GpuBusyPercent, got.VcnBusyPercent)
	}
	if got.Source == nil || *got.Source != "pmset" {
		t.Fatalf("source = %v, want pmset", got.Source)
	}
	if got.ThermalPressure == nil || *got.ThermalPressure != "nominal" {
		t.Fatalf("thermalPressure = %v, want nominal", got.ThermalPressure)
	}
	if got.CpuSpeedLimitPercent == nil || *got.CpuSpeedLimitPercent != 100 {
		t.Fatalf("cpuSpeedLimitPercent = %v, want 100", got.CpuSpeedLimitPercent)
	}

	// Healthy Mac that never recorded a warning: pmset prints only the
	// three Note lines. Thermal is nominal, speed stays unknown (null).
	healthy := parsePmsetTherm("Note: No thermal warning level has been recorded\n" +
		"Note: No performance warning level has been recorded\n" +
		"Note: No CPU power status has been recorded\n")
	if healthy.ThermalPressure == nil || *healthy.ThermalPressure != "nominal" {
		t.Fatalf("healthy thermalPressure = %v, want nominal", healthy.ThermalPressure)
	}
	if healthy.CpuSpeedLimitPercent != nil {
		t.Fatalf("healthy cpuSpeedLimitPercent = %v, want null (unknown, not invented)", *healthy.CpuSpeedLimitPercent)
	}
	if healthy.Source == nil || *healthy.Source != "pmset" {
		t.Fatalf("healthy source = %v, want pmset", healthy.Source)
	}

	warning := parsePmsetTherm("Thermal Pressure: fair\nCPU_Speed_Limit: 85\n")
	if warning.ThermalPressure == nil || *warning.ThermalPressure != "fair" {
		t.Fatalf("warning thermalPressure = %v, want fair", warning.ThermalPressure)
	}
	if warning.CpuSpeedLimitPercent == nil || *warning.CpuSpeedLimitPercent != 85 {
		t.Fatalf("warning cpuSpeedLimitPercent = %v, want 85", warning.CpuSpeedLimitPercent)
	}

	garbage := parsePmsetTherm("something else entirely")
	if garbage.ThermalPressure != nil || garbage.CpuSpeedLimitPercent != nil {
		t.Fatalf("garbage pmset = %+v, want null pressure/speed", garbage)
	}
	if garbage.Source == nil || *garbage.Source != "pmset" {
		t.Fatalf("garbage source = %v, want pmset", garbage.Source)
	}
}
