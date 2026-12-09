package v1

// Installed is POST /v1/installed, signed (installed.json): an updated Agent confirms that it runs Version when its
// session cannot open. The control plane records the version and answers recorded.json.
type Installed struct {
	Version string `json:"version"`
}
