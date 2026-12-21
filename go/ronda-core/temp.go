package main

// Temperature / thermal sampling (mirrors lib/memory.ts temp parsers).
//
// Linux: hwmon sensors under a root dir (default /sys/class/hwmon).
// Millidegrees / 1000. Prefer k10temp "Tctl"; else the first sensor whose
// label matches package|core|tctl on coretemp/k10temp; GPU from amdgpu
// "edge". No sensor yields nulls with no source.
//
// Darwin: no unprivileged Celsius sensor on Apple Silicon, so
// `pmset -g therm` thermal pressure level and CPU speed limit stand in.
// Unparseable output degrades to nulls, never an error.

import (
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
)

// TempSample is the additive `temp` field of the Go sample JSON. Pointer
// fields so absent values encode as null (contract: number|string|null).
type TempSample struct {
	CpuCelsius           *float64 `json:"cpuCelsius"`
	GpuCelsius           *float64 `json:"gpuCelsius"`
	Source               *string  `json:"source"`
	ThermalPressure      *string  `json:"thermalPressure,omitempty"`
	CpuSpeedLimitPercent *float64 `json:"cpuSpeedLimitPercent,omitempty"`
	GpuBusyPercent       *float64 `json:"gpuBusyPercent,omitempty"`
	VcnBusyPercent       *float64 `json:"vcnBusyPercent,omitempty"`
	// Phase 4: first hwmon fan*_input RPM (integer-valued), omitempty
	// like the busy fields so fanless hosts keep their previous shape.
	FanRpm *float64 `json:"fanRpm,omitempty"`
}

func noTemp() TempSample {
	return TempSample{CpuCelsius: nil, GpuCelsius: nil, Source: nil}
}

type hwmonSensor struct {
	label string
	milli int64
}

type hwmonDevice struct {
	name    string
	sensors []hwmonSensor
	// Phase 4: fan RPM readings (fan1_input, fan2_input, ... in index order).
	fans []int64
}

// selectFanRpm returns the first fan reading in device order (the first
// fan index of the first device that reported one), or nil. Pure.
func selectFanRpm(devices []hwmonDevice) *float64 {
	for _, dev := range devices {
		if len(dev.fans) > 0 {
			v := float64(dev.fans[0])
			return &v
		}
	}
	return nil
}

var pkgCoreLabelRe = regexp.MustCompile(`(?i)package|core|tctl`)

// selectHwmonTemp applies the CPU/GPU selection rules over read devices,
// in device order. Pure; readHwmonTemp does the filesystem work.
func selectHwmonTemp(devices []hwmonDevice) TempSample {
	var cpu *float64
	var cpuSource *string
	var gpu *float64
	sourceFor := func(dev hwmonDevice, s hwmonSensor) string {
		if s.label == "" {
			return dev.name
		}
		return dev.name + " " + s.label
	}
	mkSource := func(s string) *string { return &s }
	for _, dev := range devices {
		for _, s := range dev.sensors {
			c := float64(s.milli) / 1000.0
			if dev.name == "amdgpu" && s.label == "edge" && gpu == nil {
				v := c
				gpu = &v
			}
			if dev.name == "k10temp" && s.label == "Tctl" {
				v := c
				cpu = &v
				src := sourceFor(dev, s)
				cpuSource = mkSource(src)
			}
		}
	}
	if cpu == nil {
	outer:
		for _, dev := range devices {
			if dev.name != "coretemp" && dev.name != "k10temp" {
				continue
			}
			for _, s := range dev.sensors {
				if pkgCoreLabelRe.MatchString(s.label) {
					v := float64(s.milli) / 1000.0
					cpu = &v
					src := sourceFor(dev, s)
					cpuSource = mkSource(src)
					break outer
				}
			}
		}
	}
	return TempSample{CpuCelsius: cpu, GpuCelsius: gpu, Source: cpuSource, FanRpm: selectFanRpm(devices)}
}

// readHwmonTemp reads every hwmon* device under root. Any read failure
// skips that device/sensor; a missing root yields the null temp.
func readHwmonTemp(root string) TempSample {
	entries, err := os.ReadDir(root)
	if err != nil {
		return noTemp()
	}
	names := []string{}
	for _, e := range entries {
		// /sys/class/hwmon/hwmon* are symlinks to device dirs; DirEntry.IsDir
		// is false for them, so filter by name and let the name read below
		// (which follows symlinks) skip anything that is not a device.
		if strings.HasPrefix(e.Name(), "hwmon") {
			names = append(names, e.Name())
		}
	}
	sort.Strings(names)
	devices := []hwmonDevice{}
	for _, entry := range names {
		dir := filepath.Join(root, entry)
		nameBytes, err := os.ReadFile(filepath.Join(dir, "name"))
		if err != nil {
			continue
		}
		dev := hwmonDevice{name: strings.TrimSpace(string(nameBytes))}
		for i := 1; i <= 16; i++ {
			raw, err := os.ReadFile(filepath.Join(dir, "temp"+strconv.Itoa(i)+"_input"))
			if err != nil {
				continue
			}
			milli, err := strconv.ParseInt(strings.TrimSpace(string(raw)), 10, 64)
			if err != nil {
				continue
			}
			label := ""
			if lb, err := os.ReadFile(filepath.Join(dir, "temp"+strconv.Itoa(i)+"_label")); err == nil {
				label = strings.TrimSpace(string(lb))
			}
			dev.sensors = append(dev.sensors, hwmonSensor{label: label, milli: milli})
		}
		for i := 1; i <= 16; i++ {
			raw, err := os.ReadFile(filepath.Join(dir, "fan"+strconv.Itoa(i)+"_input"))
			if err != nil {
				continue
			}
			rpm, err := strconv.ParseInt(strings.TrimSpace(string(raw)), 10, 64)
			if err != nil || rpm < 0 {
				continue
			}
			dev.fans = append(dev.fans, rpm)
		}
		devices = append(devices, dev)
	}
	return selectHwmonTemp(devices)
}

// defaultDrmRoot is the sysfs DRM root read for iGPU busy percents on Linux.
var defaultDrmRoot = "/sys/class/drm"

var drmCardRe = regexp.MustCompile(`^card\d+$`)

// readDrmBusyPercent reads one busy file (gpu_busy_percent or
// vcn_busy_percent) from the first sorted card device under drmRoot
// where the file exists and parses as a number in 0..100. Any failure
// (missing root, missing file, garbage, out of range) yields nil and
// never an error: busy is best-effort telemetry layered on the sample.
func readDrmBusyPercent(drmRoot string, file string) *float64 {
	entries, err := os.ReadDir(drmRoot)
	if err != nil {
		return nil
	}
	names := []string{}
	for _, e := range entries {
		if drmCardRe.MatchString(e.Name()) {
			names = append(names, e.Name())
		}
	}
	sort.Strings(names)
	for _, name := range names {
		raw, err := os.ReadFile(filepath.Join(drmRoot, name, "device", file))
		if err != nil {
			continue
		}
		v, err := strconv.ParseFloat(strings.TrimSpace(string(raw)), 64)
		if err != nil || v < 0 || v > 100 {
			continue
		}
		out := v
		return &out
	}
	return nil
}

// readDrmBusy reads gpu and vcn busy percents independently (each file
// may come from a different card on multi-GPU hosts; both are nil when
// sysfs has neither, which is the common case off AMD).
func readDrmBusy(drmRoot string) (gpuBusy *float64, vcnBusy *float64) {
	return readDrmBusyPercent(drmRoot, "gpu_busy_percent"), readDrmBusyPercent(drmRoot, "vcn_busy_percent")
}

// withDrmBusy layers DRM busy percents onto a hwmon temp sample. Busy
// fills even when no hwmon sensor exists; darwin paths never call this,
// so their busy fields stay absent (omitempty).
func withDrmBusy(t TempSample, drmRoot string) TempSample {
	t.GpuBusyPercent, t.VcnBusyPercent = readDrmBusy(drmRoot)
	return t
}

var (
	thermalPressureRe = regexp.MustCompile(`Thermal Pressure:\s*(\S+)`)
	cpuSpeedLimitRe   = regexp.MustCompile(`CPU_Speed_Limit:\s*([\d.]+)`)
	// Healthy Macs that never recorded a warning print Note lines instead
	// of the Thermal Pressure/CPU_Speed_Limit lines. No thermal warning
	// recorded means nominal; no performance warning recorded leaves the
	// speed limit unknown (null, never invented as 100).
	noThermalWarningRe = regexp.MustCompile(`No thermal warning level has been recorded`)
)

// parsePmsetTherm parses `pmset -g therm` output. Shape mismatches
// degrade to null pressure/speed with source "pmset"; never an error.
func parsePmsetTherm(text string) TempSample {
	out := TempSample{Source: strPtr("pmset")}
	if m := thermalPressureRe.FindStringSubmatch(text); m != nil {
		out.ThermalPressure = &m[1]
	} else if noThermalWarningRe.MatchString(text) {
		out.ThermalPressure = strPtr("nominal")
	}
	if m := cpuSpeedLimitRe.FindStringSubmatch(text); m != nil {
		if v, err := strconv.ParseFloat(m[1], 64); err == nil {
			out.CpuSpeedLimitPercent = &v
		}
	}
	return out
}

func strPtr(s string) *string { return &s }
