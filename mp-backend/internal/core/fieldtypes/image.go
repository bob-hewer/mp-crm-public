package fieldtypes

// ImageVariant identifies a stored rendition. A new crop gets a new ID.
type ImageVariant struct {
	ID     string `json:"id"`
	Width  int    `json:"width"`
	Height int    `json:"height"`
}
