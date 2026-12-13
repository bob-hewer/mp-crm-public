package transfer

import (
	"maps"
	"slices"

	"mpcrm/internal/core/records"
)

// Tarjan's algorithm yields referenced components before their dependents.
// Keep a cyclic group in one ordinary multi-root command so required links
// never have to be temporarily cleared. All pages share one transaction.
func orderRows(rows map[string]imported) ([][]records.Node, error) {
	type mark struct {
		index, low int
		active     bool
	}
	marks := map[string]*mark{}
	var stack []string
	var pages [][]records.Node
	var visit func(string) error
	visit = func(id string) error {
		index := len(marks)
		m := &mark{index, index, true}
		marks[id] = m
		stack = append(stack, id)
		for _, target := range rows[id].links {
			if _, inside := rows[target.ID]; !inside {
				continue
			}
			if other := marks[target.ID]; other == nil {
				if err := visit(target.ID); err != nil {
					return err
				}
				m.low = min(m.low, marks[target.ID].low)
			} else if other.active {
				m.low = min(m.low, other.index)
			}
		}
		if m.low != m.index {
			return nil
		}
		var group []records.Node
		for {
			last := stack[len(stack)-1]
			stack = stack[:len(stack)-1]
			marks[last].active = false
			group = append(group, rows[last].node)
			if last == id {
				break
			}
		}
		if len(group) > records.MaxRequestRecords {
			return records.ErrInvalid
		}
		n := len(pages)
		if n == 0 || len(pages[n-1])+len(group) > records.MaxRequestRecords {
			pages = append(pages, group)
		} else {
			pages[n-1] = append(pages[n-1], group...)
		}
		return nil
	}
	for _, id := range slices.Sorted(maps.Keys(rows)) {
		if marks[id] == nil {
			if err := visit(id); err != nil {
				return nil, err
			}
		}
	}
	return pages, nil
}
