package main

// Grouping port of lib/procs.ts lines 207-369 (groupConsumers,
// groupByThread, totalsByKind) plus describe (296-306) and the
// formatBytes helper in lib/format.ts (17-36, already in format.go).
// Mirrored rules, each cited to the TS line it comes from:
//
//   - byPid map built from all rows, last row for a pid wins (212-213).
//   - rootOf climb stops at missing parent, parent pid <= 1, or a
//     pid already in the seen set (230-235).
//   - rootOf hard stops when the parent kind is system, bb, or agent (236-238).
//   - sameIdentity: parent.kind == current.kind OR
//     (current.kind == "other" AND parent.kind != "other") (242-244);
//     stop when false (244).
//   - system rows are excluded as group members entirely (252).
//   - group insertion order follows input row order; members append in
//     input row order (250-257).
//   - default minBytes is 32*1024*1024; groups with bytes < minBytes are
//     excluded, so exactly minBytes is included (259, 263).
//   - threadId: root.threadId, else the sole distinct non-null member
//     threadId, else null (268-272).
//   - port: root.port, else the first member port in input order, else null (273).
//   - consumer fields: id "pid:<rootPid>", label describe(root, count),
//     detail root.command, kind/rootPid/parentPid/ageSeconds from the
//     root, bytes summed over members, processCount = member count,
//     pids in member input order, cpuPercent summed in member order,
//     threadTitle from titles map or null (274-289).
//   - consumers sorted by bytes descending, stable for ties (291).
//   - describe labels: browser-automation "Headless browser", dev-server
//     "Dev server" plus " on :<port>" only when root.port is non-null,
//     test-runner "Test runner", toolchain "<name> (build)", agent
//     "Agent: <name>", default "<name>", each with " (N processes)"
//     suffix when member count > 1 (296-306).
//   - groupByThread skips consumers with null threadId (322).
//   - groupByThread detail joins the first 4 "label formatBytes(bytes)"
//     entries with " · " (335-338).
//   - groupByThread kind/rootPid/parentPid come from the first group
//     member in consumers order (339-343), ageSeconds is the max (345),
//     port is the first non-null port in the group (349), label and
//     threadTitle both fall back to threadId when the title is missing
//     (331, 334, 348).
//   - threads sorted by bytes descending, stable for ties (352).
//   - totalsByKind sums bytes and processCount per kind over consumers,
//     sorted by bytes descending stable by first-seen kind order (356-369).
//
// Kind strings are passed through untouched: an unknown kind is treated
// exactly like any other value the TS functions would see, including the
// system/bb/agent/other comparisons above. No kind enum filter is applied.

import (
	"encoding/json"
	"fmt"
	"io"
	"math"
	"os"
	"sort"
	"strings"
)

// Consumer mirrors lib/contract.ts consumerSchema / the TS Consumer in
// lib/procs.ts (274-289, 332-350). Field order matches the TS object
// literal order so JSON output reads the same way.
type Consumer struct {
	ID           string      `json:"id"`
	Label        string      `json:"label"`
	Detail       string      `json:"detail"`
	Kind         ProcessKind `json:"kind"`
	Bytes        int64       `json:"bytes"`
	ProcessCount int         `json:"processCount"`
	RootPid      int         `json:"rootPid"`
	ParentPid    int         `json:"parentPid"`
	Pids         []int       `json:"pids"`
	AgeSeconds   float64     `json:"ageSeconds"`
	CPUPercent   float64     `json:"cpuPercent"`
	ThreadID     *string     `json:"threadId"`
	ThreadTitle  *string     `json:"threadTitle"`
	Port         *int        `json:"port"`
	// Phase 4: sum of present member instants, nil when none present.
	InstantCPUPercent *float64 `json:"instantCpuPercent"`
	// Phase 4: any member's exe was deleted while running.
	DeletedExe bool `json:"deletedExe,omitempty"`
}

// isShimCommand mirrors lib/procs.ts isShimCommand.
func isShimCommand(command, name string) bool {
	return name == "containerd-shim-runc-v2" || strings.Contains(command, "containerd-shim-runc-v2")
}

// dominantContainerIDShort mirrors lib/procs.ts dominantContainerIdShort:
// the shim root's id, else the sole distinct member id, else a strict
// majority id, else nil.
func dominantContainerIDShort(root ProcessRow, members []ProcessRow) *string {
	if root.ContainerIDShort != nil && isShimCommand(root.Command, root.Name) {
		return root.ContainerIDShort
	}
	counts := map[string]int{}
	var order []string
	for _, member := range members {
		if member.ContainerIDShort == nil {
			continue
		}
		id := *member.ContainerIDShort
		if _, seen := counts[id]; !seen {
			order = append(order, id)
		}
		counts[id]++
	}
	if len(counts) == 0 {
		return nil
	}
	if len(counts) == 1 {
		id := order[0]
		return &id
	}
	total := 0
	for _, c := range counts {
		total += c
	}
	var best *string
	bestCount := 0
	tied := false
	for _, id := range order {
		count := counts[id]
		if count > bestCount {
			v := id
			best = &v
			bestCount = count
			tied = false
		} else if count == bestCount {
			tied = true
		}
	}
	if !tied && best != nil && bestCount > total/2 {
		return best
	}
	return nil
}

// sumInstantCPU mirrors lib/procs.ts sumInstantCpuPercent: sum of
// present values rounded to 2 decimals, nil when none are present.
func sumInstantCPU(values []*float64) *float64 {
	var sum *float64
	for _, v := range values {
		if v == nil {
			continue
		}
		if sum == nil {
			f := *v
			sum = &f
		} else {
			*sum += *v
		}
	}
	if sum == nil {
		return nil
	}
	rounded := math.Round(*sum*100) / 100
	return &rounded
}

// groupDetailText mirrors lib/procs.ts groupDetail: root command plus
// " · <containerIdShort>" and/or " (deleted exe)" suffixes.
func groupDetailText(root ProcessRow, members []ProcessRow) string {
	detail := root.Command
	if cid := dominantContainerIDShort(root, members); cid != nil {
		detail += " · " + *cid
	}
	if root.DeletedExe {
		detail += " (deleted exe)"
	}
	return detail
}

type groupInput struct {
	Rows     []ProcessRow      `json:"rows"`
	Titles   map[string]string `json:"titles"`
	MinBytes *int64            `json:"minBytes"`
}

type groupOutput struct {
	Consumers []Consumer  `json:"consumers"`
	Threads   []Consumer  `json:"threads"`
	ByKind    []KindTotal `json:"byKind"`
}

const defaultGroupMinBytes = 32 * 1024 * 1024

// groupStdinLimit caps the `group` stdin read. Live input is about 142 KB
// at 600 rows and classify output is already capped at 16 MiB on the TS
// side, so 32 MiB is generous headroom while bounding direct-invocation
// junk feeds. Package-level var so tests can shrink it.
var groupStdinLimit int64 = 32 * 1024 * 1024

// readGroupInput reads at most limit+1 bytes and errors past the limit, so
// allocation never grows unbounded before parsing.
func readGroupInput(r io.Reader) ([]byte, error) {
	data, err := io.ReadAll(io.LimitReader(r, groupStdinLimit+1))
	if err != nil {
		return nil, err
	}
	if int64(len(data)) > groupStdinLimit {
		return nil, fmt.Errorf("group: input exceeds %d byte limit", groupStdinLimit)
	}
	return data, nil
}

// addSaturatingInt64 sums bytes with saturation at int64 bounds instead of
// two's-complement wrap. Crafted-input-only guard: production sums are
// bounded by host RAM and never approach the bounds.
func addSaturatingInt64(a, b int64) int64 {
	if b > 0 && a > math.MaxInt64-b {
		return math.MaxInt64
	}
	if b < 0 && a < math.MinInt64-b {
		return math.MinInt64
	}
	return a + b
}

func runGroup(args []string) error {
	data, err := readGroupInput(os.Stdin)
	if err != nil {
		return err
	}
	in, err := decodeGroupInput(data)
	if err != nil {
		return err
	}
	out := computeGroup(in.Rows, in.Titles, in.MinBytes)
	return json.NewEncoder(os.Stdout).Encode(out)
}

// decodeGroupInput parses the single JSON object on stdin. Bad JSON is an
// error here, so runGroup prints nothing to stdout and exits nonzero.
func decodeGroupInput(data []byte) (groupInput, error) {
	var in groupInput
	if err := json.Unmarshal(data, &in); err != nil {
		return groupInput{}, fmt.Errorf("group: bad input JSON: %w", err)
	}
	return in, nil
}

// computeGroup is the pure grouping core: rows in, titles in, the
// consumers/threads/byKind triple out. Bad JSON never reaches here.
func computeGroup(rows []ProcessRow, titles map[string]string, minBytes *int64) groupOutput {
	if rows == nil {
		rows = []ProcessRow{}
	}
	if titles == nil {
		titles = map[string]string{}
	}
	consumers := groupConsumers(rows, titles, minBytes)
	return groupOutput{
		Consumers: consumers,
		Threads:   groupByThread(consumers, titles),
		ByKind:    totalsByKindConsumers(consumers),
	}
}

// groupConsumers mirrors lib/procs.ts groupConsumers (207-293).
func groupConsumers(rows []ProcessRow, titles map[string]string, minBytesOpt *int64) []Consumer {
	byPid := make(map[int]ProcessRow, len(rows))
	for _, row := range rows {
		byPid[row.PID] = row
	}

	// rootOf climb (230-248): stops at missing parent, pid <= 1, seen
	// cycle, system/bb/agent parent, or a non-identical parent.
	//
	// Memoized per groupConsumers call, keyed by pid, but only for walks
	// that terminate at a seen-independent stop (missing parent, pid<=1,
	// system/bb/agent hard stop, or non-identical parent). For such walks
	// every canonical node on the path shares the same terminator, so
	// caching that root per pid is exact and collapses deep chains to O(n).
	//
	// Cycle-terminating walks are never cached and never shortcut: TS seen
	// semantics give each cycle member a different root (the predecessor
	// of the starting node in the cycle, e.g. rootOf(A)=C for A->B->C->A,
	// rootOf(B)=A, rootOf(C)=B), and a row feeding into a cycle gets
	// rootOf(entry), so path compression across a cycle would be wrong.
	// A cached acyclic root can never be shortcut into from a walk whose
	// canonical path revisits a seen pid, because that would make the
	// cached walk itself cycle-terminating and thus uncached.
	//
	// Duplicate pids: byPid keeps the last row, but rootOf(start) uses the
	// start row itself for the first step, including its pid in seen. So a
	// non-canonical start row (not == byPid[start.PID]) never takes the
	// start shortcut and never shortcuts mid-walk (its extra seen pid
	// could occur in a cached walk); canonical nodes it climbs through
	// may still be cached, since their own walks are seen-independent
	// suffixes of this walk.
	rootCache := make(map[int]ProcessRow)
	rootOf := func(row ProcessRow) ProcessRow {
		canonicalStart := false
		if canon, ok := byPid[row.PID]; ok && canon == row {
			canonicalStart = true
			if root, ok := rootCache[row.PID]; ok {
				return root
			}
		}
		var path []ProcessRow // canonical nodes climbed to, in climb order
		current := row
		seen := map[int]bool{row.PID: true}
		for {
			parent, ok := byPid[current.PPID]
			if !ok || parent.PID <= 1 {
				break
			}
			if seen[parent.PID] {
				// Cycle stop: exact TS result for this start, no caching.
				return current
			}
			if parent.Kind == KindSystem || parent.Kind == KindBB || parent.Kind == KindAgent {
				break
			}
			sameIdentity := parent.Kind == current.Kind ||
				(current.Kind == KindOther && parent.Kind != KindOther)
			if !sameIdentity {
				break
			}
			if canonicalStart {
				if root, ok := rootCache[parent.PID]; ok {
					// Shortcut: every canonical node on path shares this
					// root (same seen-independent terminator argument).
					for _, node := range path {
						rootCache[node.PID] = root
					}
					rootCache[row.PID] = root
					return root
				}
			}
			seen[parent.PID] = true
			path = append(path, parent)
			current = parent
		}
		// Seen-independent terminator at current: cache for canonical
		// start (if any) and every canonical node climbed through.
		if canonicalStart {
			rootCache[row.PID] = current
		}
		for _, node := range path {
			rootCache[node.PID] = current
		}
		return current
	}

	type group struct {
		root    ProcessRow
		members []ProcessRow
	}
	groupsByRoot := make(map[int]int, len(rows))
	var groups []*group
	for _, row := range rows {
		if row.Kind == KindSystem {
			continue
		}
		root := rootOf(row)
		if idx, ok := groupsByRoot[root.PID]; ok {
			groups[idx].members = append(groups[idx].members, row)
		} else {
			groupsByRoot[root.PID] = len(groups)
			groups = append(groups, &group{root: root, members: []ProcessRow{row}})
		}
	}

	minBytes := int64(defaultGroupMinBytes)
	if minBytesOpt != nil {
		minBytes = *minBytesOpt
	}

	consumers := make([]Consumer, 0, len(groups))
	for _, g := range groups {
		root := g.root
		members := g.members
		var bytes int64
		var cpu float64
		pids := make([]int, 0, len(members))
		memberThreads := make(map[string]bool)
		instants := make([]*float64, 0, len(members))
		deletedExe := false
		for _, row := range members {
			bytes = addSaturatingInt64(bytes, row.RSSBytes)
			cpu += row.CPUPercent
			instants = append(instants, row.InstantCPUPercent)
			if row.DeletedExe {
				deletedExe = true
			}
			pids = append(pids, row.PID)
			if row.ThreadID != nil {
				memberThreads[*row.ThreadID] = true
			}
		}
		if bytes < minBytes {
			continue
		}
		var threadID *string
		if root.ThreadID != nil {
			threadID = root.ThreadID
		} else if len(memberThreads) == 1 {
			for id := range memberThreads {
				v := id
				threadID = &v
			}
		}
		port := root.Port
		if port == nil {
			for _, row := range members {
				if row.Port != nil {
					port = row.Port
					break
				}
			}
		}
		var threadTitle *string
		if threadID != nil {
			if title, ok := titles[*threadID]; ok {
				v := title
				threadTitle = &v
			}
		}
		consumers = append(consumers, Consumer{
			ID:                fmt.Sprintf("pid:%d", root.PID),
			Label:             describeConsumer(root, len(members)),
			Detail:            groupDetailText(root, members),
			Kind:              root.Kind,
			Bytes:             bytes,
			ProcessCount:      len(members),
			RootPid:           root.PID,
			ParentPid:         root.PPID,
			Pids:              pids,
			AgeSeconds:        root.AgeSeconds,
			CPUPercent:        cpu,
			ThreadID:          threadID,
			ThreadTitle:       threadTitle,
			Port:              port,
			InstantCPUPercent: sumInstantCPU(instants),
			DeletedExe:        deletedExe,
		})
	}
	sort.SliceStable(consumers, func(i, j int) bool {
		return consumers[i].Bytes > consumers[j].Bytes
	})
	return consumers
}

// describeConsumer mirrors lib/procs.ts describe (296-306).
func describeConsumer(root ProcessRow, memberCount int) string {
	suffix := ""
	if memberCount > 1 {
		suffix = fmt.Sprintf(" (%d processes)", memberCount)
	}
	switch root.Kind {
	case KindBrowserAutomation:
		return "Headless browser" + suffix
	case KindDevServer:
		label := "Dev server"
		if root.Port != nil {
			label += fmt.Sprintf(" on :%d", *root.Port)
		}
		return label + suffix
	case KindTestRunner:
		return "Test runner" + suffix
	case KindToolchain:
		return fmt.Sprintf("%s (build)%s", root.Name, suffix)
	case KindAgent:
		return fmt.Sprintf("Agent: %s%s", root.Name, suffix)
	default:
		return root.Name + suffix
	}
}

// groupByThread mirrors lib/procs.ts groupByThread (316-354).
func groupByThread(consumers []Consumer, titles map[string]string) []Consumer {
	type threadGroup struct {
		threadID string
		members  []Consumer
	}
	indexByThread := make(map[string]int)
	var order []*threadGroup
	for _, consumer := range consumers {
		if consumer.ThreadID == nil {
			continue
		}
		if idx, ok := indexByThread[*consumer.ThreadID]; ok {
			order[idx].members = append(order[idx].members, consumer)
		} else {
			indexByThread[*consumer.ThreadID] = len(order)
			order = append(order, &threadGroup{threadID: *consumer.ThreadID, members: []Consumer{consumer}})
		}
	}

	rows := make([]Consumer, 0, len(order))
	for _, g := range order {
		threadID := g.threadID
		group := g.members
		var bytes int64
		processCount := 0
		var cpu float64
		pids := make([]int, 0)
		age := group[0].AgeSeconds
		instants := make([]*float64, 0, len(group))
		deletedExe := false
		for _, row := range group {
			bytes = addSaturatingInt64(bytes, row.Bytes)
			processCount += row.ProcessCount
			cpu += row.CPUPercent
			instants = append(instants, row.InstantCPUPercent)
			if row.DeletedExe {
				deletedExe = true
			}
			pids = append(pids, row.Pids...)
			if row.AgeSeconds > age {
				age = row.AgeSeconds
			}
		}
		title := threadID
		if t, ok := titles[threadID]; ok {
			title = t
		}
		detailParts := make([]string, 0, 4)
		for i, row := range group {
			if i >= 4 {
				break
			}
			detailParts = append(detailParts, fmt.Sprintf("%s %s", row.Label, formatBytes(float64(row.Bytes))))
		}
		var port *int
		for _, row := range group {
			if row.Port != nil {
				port = row.Port
				break
			}
		}
		tid := threadID
		threadTitle := title
		rows = append(rows, Consumer{
			ID:                fmt.Sprintf("thread:%s", threadID),
			Label:             title,
			Detail:            strings.Join(detailParts, " · "),
			Kind:              group[0].Kind,
			Bytes:             bytes,
			ProcessCount:      processCount,
			RootPid:           group[0].RootPid,
			ParentPid:         group[0].ParentPid,
			Pids:              pids,
			AgeSeconds:        age,
			CPUPercent:        cpu,
			ThreadID:          &tid,
			ThreadTitle:       &threadTitle,
			Port:              port,
			InstantCPUPercent: sumInstantCPU(instants),
			DeletedExe:        deletedExe,
		})
	}
	sort.SliceStable(rows, func(i, j int) bool {
		return rows[i].Bytes > rows[j].Bytes
	})
	return rows
}

// totalsByKindConsumers mirrors lib/procs.ts totalsByKind (356-369) over
// grouped consumers. Named apart from totalsByKind in procs.go, which sums
// over raw parsed rows for the classify output and keeps its slice-1 shape.
func totalsByKindConsumers(consumers []Consumer) []KindTotal {
	indexByKind := make(map[ProcessKind]int)
	out := make([]KindTotal, 0)
	for _, consumer := range consumers {
		if idx, ok := indexByKind[consumer.Kind]; ok {
			out[idx].Bytes = addSaturatingInt64(out[idx].Bytes, consumer.Bytes)
			out[idx].Count += consumer.ProcessCount
		} else {
			indexByKind[consumer.Kind] = len(out)
			out = append(out, KindTotal{Kind: consumer.Kind, Bytes: consumer.Bytes, Count: consumer.ProcessCount})
		}
	}
	sort.SliceStable(out, func(i, j int) bool {
		return out[i].Bytes > out[j].Bytes
	})
	return out
}
