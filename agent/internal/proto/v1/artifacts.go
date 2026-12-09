package v1

// CountryRanges is the artifact GET /v1/artifacts/country-ranges.<hash> (artifact.country-ranges.json): the address
// ranges of the countries a security.desired item blocks, while Hash is its countryRangesHash. They stay out of the
// work item, which the Agent fetches whenever anything in the desired state changes, and come once per change.
type CountryRanges struct {
	Hash string `json:"hash"`
	// Ranges holds each country's ranges, by ISO 3166-1 alpha-2 code: "a-b", an address or a CIDR.
	Ranges map[string][]string `json:"ranges"`
}

// CountryRangesArtifact is the artifact ID of the country ranges with this countryRangesHash.
func CountryRangesArtifact(hash string) string {
	return "country-ranges." + hash
}

// SealedArtifact is the artifact ID of the sealed bundle with this hash: GET /v1/artifacts/sealed.<hash> answers the
// bundle sealed to the Server's key, whose SHA-256 is hash.
func SealedArtifact(hash string) string {
	return "sealed." + hash
}

// SealedBundle is what a Deployment's sealed artifact holds once opened (sealed-bundle.json), never in plain text on a
// Server's disk or on the wire: its variables in order, its file mounts, and the credential that pulls its image.
type SealedBundle struct {
	Variables []Variable          `json:"variables"`
	Files     []SealedFile        `json:"files"`
	Registry  *RegistryCredential `json:"registry"`
}

// Variable is one of the container's environment variables.
type Variable struct {
	Name  string `json:"name"`
	Value string `json:"value"`
}

// SealedFile is a file mount: the absolute path it appears at in the container, its permission bits, and its content
// in standard base64.
type SealedFile struct {
	Path    string `json:"path"`
	Mode    int    `json:"mode"`
	Content string `json:"content"`
}

// RegistryCredential pulls the image from a private registry: the registry's host and the user and password it takes.
// The Agent holds it in memory for the pull only.
type RegistryCredential struct {
	Host     string `json:"host"`
	Username string `json:"username"`
	Password string `json:"password"`
}
