package main

import (
	"fmt"
	"math"
	"math/big"
	"strings"
)

// formatBytes mirrors lib/format.ts formatBytes (1024-based, digits by unit/range).
func formatBytes(b float64) string {
	if b != b { // NaN guard, mirrors Number.isFinite check in format.ts
		return "-"
	}
	units := []string{"B", "KB", "MB", "GB", "TB"}
	neg := b < 0
	v := b
	if neg {
		v = -v
	}
	unit := 0
	for v >= 1024 && unit < len(units)-1 {
		v /= 1024
		unit++
	}
	digits := 0
	if unit == 0 || v >= 100 {
		digits = 0
	} else if v >= 10 {
		digits = 1
	} else {
		digits = 2
	}
	sign := ""
	if neg {
		sign = "-"
	}
	return fmt.Sprintf("%s%s %s", sign, formatFixed(v, digits), units[unit])
}

// formatFixed mirrors JS Number.prototype.toFixed for the finite values
// formatBytes/formatPercent produce: round the exact binary value half up
// (half away from zero) at the requested digit count. Go %f rounds half to
// even, which diverges on exact ties (100.5 -> "100" vs JS "101"; TS
// lib/format.ts toFixed is the source of truth). Non-finite values keep the
// pre-existing Go fallback (%f) exactly as before.
func formatFixed(v float64, digits int) string {
	if math.IsNaN(v) || math.IsInf(v, 0) {
		return fmt.Sprintf("%.*f", digits, v)
	}
	if digits < 0 {
		digits = 0
	}
	negative := v < 0
	// Exact binary-float value as a Rat, scaled by 10^digits.
	r := new(big.Rat).SetFloat64(math.Abs(v))
	if r == nil {
		return fmt.Sprintf("%.*f", digits, v)
	}
	scale := new(big.Int).Exp(big.NewInt(10), big.NewInt(int64(digits)), nil)
	r.Mul(r, new(big.Rat).SetInt(scale))
	// floor(r + 1/2) for the (non-negative) magnitude: half up.
	r.Add(r, big.NewRat(1, 2))
	n := new(big.Int).Quo(r.Num(), r.Denom()) // r >= 0, so Quo floors
	s := n.String()
	var out string
	if digits == 0 {
		out = s
	} else {
		if len(s) <= digits {
			s = strings.Repeat("0", digits-len(s)+1) + s
		}
		out = s[:len(s)-digits] + "." + s[len(s)-digits:]
	}
	if negative {
		return "-" + out
	}
	return out
}

// formatPercent mirrors lib/format.ts formatPercent.
func formatPercent(fraction float64, digits int) string {
	if fraction != fraction {
		return "-"
	}
	return formatFixed(fraction*100, digits) + "%"
}

// formatRate mirrors lib/format.ts formatRate (bytes/sec -> "X/min", 0 stays "0").
func formatRate(bytesPerSecond float64) string {
	if bytesPerSecond != bytesPerSecond || bytesPerSecond <= 0 {
		return "0"
	}
	return formatBytes(bytesPerSecond*60) + "/min"
}
