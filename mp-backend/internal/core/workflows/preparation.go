package workflows

import (
	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
)

// A preparation contributes values to the caller's pending record command.
// It must never start a continuation, read another record, or run an effect.
// Only the published current-record update and its optional finish qualify.
func (d Definition) Preparation() (Command, bool) {
	n := d.Nodes[d.Start]
	if d.Scope != "record" || d.Compensation != "" || n.Kind != "command" || len(n.Commands) != 1 {
		return Command{}, false
	}
	if n.Next != "" {
		finish := d.Nodes[n.Next]
		if finish.Kind != "end" || !finish.Result.empty() {
			return Command{}, false
		}
	}
	cmd := n.Commands[0]
	if cmd.Op != "update" || cmd.Object != d.Object || cmd.ID.Ref != "context.id" || cmd.Version.Ref != "context.version" || cmd.MovesTask() || cmd.TaskSource != nil || cmd.MoveResponsible != nil {
		return Command{}, false
	}
	return cmd, true
}

// Resolve the same input bindings and command codecs as the queued worker.
// The record writer revalidates the combined values under the caller's ACL.
func (d Definition) Prepare(c *metadata.Catalog, f Frame) (map[string]any, error) {
	cmd, ok := d.Preparation()
	if !ok {
		return nil, records.ErrConflict
	}
	return cmd.Values.Values(f, cmd.Kinds(c))
}
