package main

import (
	"fmt"
	"math"
	"sort"
)

// PressureLevel mirrors lib/contract.ts PRESSURE_LEVELS ordering.
type PressureLevel string

const (
	LevelOK       PressureLevel = "ok"
	LevelWatch    PressureLevel = "watch"
	LevelWarn     PressureLevel = "warn"
	LevelCritical PressureLevel = "critical"
)

func levelOrder(l PressureLevel) int {
	switch l {
	case LevelOK:
		return 0
	case LevelWatch:
		return 1
	case LevelWarn:
		return 2
	case LevelCritical:
		return 3
	}
	return 0
}

// Thresholds mirrors lib/contract.ts thresholdsSchema.
type Thresholds struct {
	WatchPercent     float64 `json:"watchPercent"`
	WarnPercent      float64 `json:"warnPercent"`
	CriticalPercent  float64 `json:"criticalPercent"`
	MinHeadroomGb    float64 `json:"minHeadroomGb"`
	SwapRateMbPerMin float64 `json:"swapRateMbPerMin"`
}

// defaultThresholds mirrors lib/pressure.ts DEFAULT_THRESHOLDS.
func defaultThresholds() Thresholds {
	return Thresholds{WatchPercent: 75, WarnPercent: 85, CriticalPercent: 92, MinHeadroomGb: 3, SwapRateMbPerMin: 200}
}

type Signal struct {
	Level  PressureLevel `json:"level"`
	Detail string        `json:"detail"`
	Source string        `json:"source"`
}

type Pressure struct {
	Level        PressureLevel `json:"level"`
	Reason       string        `json:"reason"`
	Signals      []Signal      `json:"signals"`
	Thresholds   Thresholds    `json:"thresholds"`
	UsedFraction float64       `json:"usedFraction"`
}

// usedFraction mirrors lib/pressure.ts usedFraction: 0 if total<=0 else min(1, used/total).
func usedFraction(s MemorySample) float64 {
	if s.TotalBytes <= 0 {
		return 0
	}
	f := float64(s.UsedBytes) / float64(s.TotalBytes)
	if f > 1 {
		return 1
	}
	return f
}

func worst(a, b PressureLevel) PressureLevel {
	if levelOrder(a) >= levelOrder(b) {
		return a
	}
	return b
}

// gradePercent mirrors lib/pressure.ts gradePercent.
func gradePercent(s MemorySample, t Thresholds) *Signal {
	frac := usedFraction(s)
	pct := frac * 100
	detail := fmt.Sprintf("%s of %s in use", formatPercent(frac, 1), formatBytes(float64(s.TotalBytes)))
	switch {
	case pct >= t.CriticalPercent:
		return &Signal{Level: LevelCritical, Detail: detail, Source: "percent"}
	case pct >= t.WarnPercent:
		return &Signal{Level: LevelWarn, Detail: detail, Source: "percent"}
	case pct >= t.WatchPercent:
		return &Signal{Level: LevelWatch, Detail: detail, Source: "percent"}
	}
	return nil
}

// gradeHeadroom mirrors lib/pressure.ts gradeHeadroom (floor=max(0.5,minHeadroomGb)).
func gradeHeadroom(s MemorySample, t Thresholds) *Signal {
	gb := float64(s.HeadroomBytes) / math.Pow(1024, 3)
	floor := math.Max(0.5, t.MinHeadroomGb)
	detail := fmt.Sprintf("%s headroom before the machine has to page", formatBytes(float64(s.HeadroomBytes)))
	switch {
	case gb <= floor/3:
		return &Signal{Level: LevelCritical, Detail: detail, Source: "headroom"}
	case gb <= floor/1.5:
		return &Signal{Level: LevelWarn, Detail: detail, Source: "headroom"}
	case gb <= floor:
		return &Signal{Level: LevelWatch, Detail: detail, Source: "headroom"}
	}
	return nil
}

// gradeSwapRate mirrors lib/pressure.ts gradeSwapRate (limit=max(10,swapRateMbPerMin)).
func gradeSwapRate(s MemorySample, t Thresholds) *Signal {
	mbPerMin := (s.SwapInRate * 60) / math.Pow(1024, 2)
	limit := math.Max(10, t.SwapRateMbPerMin)
	detail := fmt.Sprintf("paging in %s from swap", formatRate(s.SwapInRate))
	switch {
	case mbPerMin >= limit*3:
		return &Signal{Level: LevelCritical, Detail: detail, Source: "swapRate"}
	case mbPerMin >= limit:
		return &Signal{Level: LevelWarn, Detail: detail, Source: "swapRate"}
	case mbPerMin >= limit/4:
		return &Signal{Level: LevelWatch, Detail: detail, Source: "swapRate"}
	}
	return nil
}

// gradeKernel mirrors lib/pressure.ts gradeKernel. On Linux kernelPressure is
// null (memory.ts sampleLinux), so this never fires there.
func gradeKernel(s MemorySample) *Signal {
	if s.KernelPressure == nil {
		return nil
	}
	switch *s.KernelPressure {
	case "critical":
		return &Signal{Level: LevelCritical, Detail: "the kernel reports critical memory pressure", Source: "kernel"}
	case "warn":
		return &Signal{Level: LevelWarn, Detail: "the kernel reports elevated memory pressure", Source: "kernel"}
	}
	return nil
}

// evaluatePressure mirrors lib/pressure.ts evaluatePressure: grade four signals
// independently, worst wins, signals sorted worst-level first. The TS sort is
// stable on the insertion order [kernel, headroom, swapRate, percent]; Go's
// sort.SliceStable preserves that order within equal levels.
func evaluatePressure(s MemorySample, t Thresholds) Pressure {
	candidates := []*Signal{gradeKernel(s), gradeHeadroom(s, t), gradeSwapRate(s, t), gradePercent(s, t)}
	var signals []Signal
	for _, sig := range candidates {
		if sig != nil {
			signals = append(signals, *sig)
		}
	}
	if signals == nil {
		signals = []Signal{}
	}
	sort.SliceStable(signals, func(i, j int) bool {
		return levelOrder(signals[i].Level) > levelOrder(signals[j].Level)
	})
	level := LevelOK
	for _, sig := range signals {
		level = worst(level, sig.Level)
	}
	reason := ""
	if len(signals) == 0 {
		reason = fmt.Sprintf("%s headroom, no swap activity", formatBytes(float64(s.HeadroomBytes)))
	} else {
		reason = signals[0].Detail
	}
	return Pressure{Level: level, Reason: reason, Signals: signals, Thresholds: t, UsedFraction: usedFraction(s)}
}

// cadenceMs mirrors lib/policy.ts cadenceMs: configured interval is the
// pressured rate; healthy (ok) is 6x, watch is 2x, warn/critical is 1x.
func cadenceMs(sampleSeconds int, level PressureLevel) int64 {
	base := int64(sampleSeconds) * 1000
	switch level {
	case LevelCritical, LevelWarn:
		return base
	case LevelWatch:
		return base * 2
	default:
		return base * 6
	}
}

// needsProcessTable mirrors the guard tier gate in server.ts: level ok sleeps
// after totals-only sampling (lines 1361-1368); tier two (process table) is
// only reached at watch or above (lines 1370-1372).
func needsProcessTable(level PressureLevel) bool {
	return level != LevelOK
}
