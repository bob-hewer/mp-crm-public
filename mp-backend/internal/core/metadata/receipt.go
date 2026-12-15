package metadata

import "mpcrm/internal/utils/jsonutil"

// A compiled field setting may use the full independent JSON value budget.
// Its receipt wraps it in Definitions, the objects map, an Object, its fields
// map, a Field and its settings map. Source files keep their normal limit.
const maxReceiptDepth = jsonutil.MaxDepth + 6

// DecodeDefinitions reads the applied definition recorded by this version of
// the engine. Unknown properties can change the meaning of existing rows, so
// opening a newer format must never silently discard them.
func DecodeDefinitions(data []byte) (Definitions, error) {
	var d Definitions
	doc, err := jsonutil.ParseObjectWithDepth(data, maxReceiptDepth)
	if err != nil {
		return d, err
	}
	err = decodeSource(doc, &d)
	return d, err
}
