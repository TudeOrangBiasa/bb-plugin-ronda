package main

// Darwin sampling: a port of lib/memory.ts sampleDarwin (lines 103-170)
// and its parsers (parseVmStat, parseSwapUsage, parseKernelPressure,
// swapCounters). All parsers are pure functions over fixture text so the
// linux test suite can pin darwin behavior; the live readers exec
// /usr/bin/vm_stat and /usr/sbin/sysctl only on darwin (or when a
// --vmstat-file/--sysctl-file override names a fixture instead).
//
// One deliberate superset over TS: TS feeds the bare `-n` sysctl pressure
// line ("2") to a colon-requiring regex, so its live kernelPressure is
// always null. parseKernelPressureDarwin accepts both the colon form the
// TS unit tests use and the bare form `sysctl -n` actually prints.

import (
	"context"
	"os"
	"os/exec"
	"regexp"
	"strconv"
	"strings"
	"time"
)

var (
	pageSizeRe   = regexp.MustCompile(`page size of (\d+) bytes`)
	vmStatLineRe = regexp.MustCompile(`^"?([^":]+)"?:\s+(\d+)\.?$`)
	swapTotalRe  = regexp.MustCompile(`total\s*=\s*([\d.]+)([KMG])`)
	swapUsedRe   = regexp.MustCompile(`used\s*=\s*([\d.]+)([KMG])`)
	pressureRe   = regexp.MustCompile(`:\s*(\d+)`)
	bareNumberRe = regexp.MustCompile(`^\s*(\d+)\s*$`)
)

// parseVmStatDarwin mirrors lib/memory.ts parseVmStat.
func parseVmStatDarwin(text string) (int64, map[string]int64) {
	pageSize := int64(4096)
	if m := pageSizeRe.FindStringSubmatch(text); m != nil {
		if n, err := strconv.ParseInt(m[1], 10, 64); err == nil {
			pageSize = n
		}
	}
	pages := map[string]int64{}
	for _, line := range strings.Split(text, "\n") {
		m := vmStatLineRe.FindStringSubmatch(strings.TrimSpace(line))
		if m == nil {
			continue
		}
		n, err := strconv.ParseInt(m[2], 10, 64)
		if err != nil {
			continue
		}
		pages[strings.ToLower(strings.TrimSpace(m[1]))] = n
	}
	return pageSize, pages
}

// parseSwapUsageDarwin mirrors lib/memory.ts parseSwapUsage.
func parseSwapUsageDarwin(text string) (totalBytes, usedBytes int64) {
	scale := func(v, unit string) int64 {
		n, err := strconv.ParseFloat(v, 64)
		if err != nil {
			return 0
		}
		switch unit {
		case "G":
			return int64(n * 1024 * 1024 * 1024)
		case "M":
			return int64(n * 1024 * 1024)
		case "K":
			return int64(n * 1024)
		}
		return int64(n)
	}
	if m := swapTotalRe.FindStringSubmatch(text); m != nil {
		totalBytes = scale(m[1], m[2])
	}
	if m := swapUsedRe.FindStringSubmatch(text); m != nil {
		usedBytes = scale(m[1], m[2])
	}
	return totalBytes, usedBytes
}

// parseKernelPressureDarwin mirrors lib/memory.ts parseKernelPressure and
// additionally accepts the bare number `sysctl -n` prints (see header).
func parseKernelPressureDarwin(text string) *string {
	value := ""
	if m := pressureRe.FindStringSubmatch(text); m != nil {
		value = m[1]
	} else if m := bareNumberRe.FindStringSubmatch(text); m != nil {
		value = m[1]
	}
	var out string
	switch value {
	case "4":
		out = "critical"
	case "2":
		out = "warn"
	case "1":
		out = "normal"
	default:
		return nil
	}
	return &out
}

// swapCountersDarwin mirrors lib/memory.ts swapCounters: Swapins when the
// key exists (even at 0), else the Pageins stand-in.
func swapCountersDarwin(pages map[string]int64) (inPages, outPages int64) {
	pick := func(swapKey, pageKey string) int64 {
		if v, ok := pages[swapKey]; ok {
			return v
		}
		return pages[pageKey]
	}
	return pick("swapins", "pageins"), pick("swapouts", "pageouts")
}

// buildSampleDarwin mirrors lib/memory.ts sampleDarwin (lines 111-169)
// field-for-field. sysctlText is the three-line `sysctl -n hw.memsize
// vm.swapusage kern.memorystatus_vm_pressure_level` output. prevElapsedMs
// is the shim-supplied window for the rate(cursor) delta, as on linux.
// Returns the sample and the new rate cursor (swap counters + page size).
func buildSampleDarwin(vmStatText, sysctlText string, prev *swapCursor, prevElapsedMs, nowMs int64) (MemorySample, swapCursor) {
	pageSize, pages := parseVmStatDarwin(vmStatText)
	sysctlLines := strings.Split(sysctlText, "\n")
	lineAt := func(i int) string {
		if i < len(sysctlLines) {
			return sysctlLines[i]
		}
		return ""
	}
	get := func(key string) int64 { return pages[key] }
	bytesOf := func(key string) int64 { return get(key) * pageSize }

	var totalBytes int64
	if n, err := strconv.ParseInt(strings.TrimSpace(lineAt(0)), 10, 64); err == nil {
		totalBytes = n
	}
	swapTotal, swapUsed := parseSwapUsageDarwin(lineAt(1))

	wiredBytes := bytesOf("pages wired down")
	compressedBytes := bytesOf("pages occupied by compressor")
	purgeableBytes := bytesOf("pages purgeable")
	cachedFileBytes := bytesOf("file-backed pages")
	freeBytes := bytesOf("pages free")
	speculativeBytes := bytesOf("pages speculative")

	// App Memory: anonymous minus purgeable (may be reclaimed on demand).
	appBytes := bytesOf("anonymous pages") - purgeableBytes
	if appBytes < 0 {
		appBytes = 0
	}
	headroomBytes := freeBytes + speculativeBytes + cachedFileBytes + purgeableBytes

	compressorPages := get("pages occupied by compressor")
	storedPages := get("pages stored in compressor")

	curIn, curOut := swapCountersDarwin(pages)
	cursor := swapCursor{swapInPages: curIn, swapOutPages: curOut, pageSize: pageSize, atMs: nowMs}

	var inRate, outRate float64
	if prev != nil {
		elapsed := prevElapsedMs
		if elapsed <= 0 {
			elapsed = nowMs - prev.atMs
		}
		inRate = rateBytesPerSec(curIn, prev.swapInPages, elapsed, pageSize)
		outRate = rateBytesPerSec(curOut, prev.swapOutPages, elapsed, pageSize)
	}

	ratio := 1.0
	if compressorPages > 0 {
		ratio = float64(storedPages) / float64(compressorPages)
	}

	return MemorySample{
		AtMs:             nowMs,
		TotalBytes:       totalBytes,
		FreeBytes:        freeBytes,
		AppBytes:         appBytes,
		WiredBytes:       wiredBytes,
		CompressedBytes:  compressedBytes,
		CachedFileBytes:  cachedFileBytes,
		PurgeableBytes:   purgeableBytes,
		HeadroomBytes:    headroomBytes,
		AvailableBytes:   headroomBytes,
		UsedBytes:        appBytes + wiredBytes + compressedBytes,
		SwapTotalBytes:   swapTotal,
		SwapUsedBytes:    swapUsed,
		SwapInRate:       inRate,
		SwapOutRate:      outRate,
		CompressionRatio: ratio,
		KernelPressure:   parseKernelPressureDarwin(lineAt(2)),
	}, cursor
}

// readDarwinSampleInputs loads vm_stat and sysctl text, from fixture files
// when the paths are non-empty (tests, always available) or by exec'ing the
// system tools (darwin live mode).
func readDarwinSampleInputs(vmStatFile, sysctlFile string) (string, string, error) {
	var vmStatText string
	if vmStatFile != "" {
		data, err := os.ReadFile(vmStatFile)
		if err != nil {
			return "", "", err
		}
		vmStatText = string(data)
	} else {
		out, err := execCommandDarwin("/usr/bin/vm_stat")
		if err != nil {
			return "", "", err
		}
		vmStatText = out
	}
	var sysctlText string
	if sysctlFile != "" {
		data, err := os.ReadFile(sysctlFile)
		if err != nil {
			return "", "", err
		}
		sysctlText = string(data)
	} else {
		out, err := execCommandDarwin("/usr/sbin/sysctl", "-n", "hw.memsize", "vm.swapusage", "kern.memorystatus_vm_pressure_level")
		if err != nil {
			return "", "", err
		}
		sysctlText = out
	}
	return vmStatText, sysctlText, nil
}

func execCommandDarwin(name string, args ...string) (string, error) {
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	out, err := exec.CommandContext(ctx, name, args...).Output()
	if err != nil {
		return "", err
	}
	return string(out), nil
}
