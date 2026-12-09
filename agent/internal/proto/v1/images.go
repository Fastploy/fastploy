package v1

// ImageResolve asks POST agent:80/v1/runtime/images/resolve (image.resolve.json) for the digest an image's tag names
// now, read from its registry the way a pull reads it. The control plane asks when it cannot reach the registry
// itself, as for a registry on the customer's private network, so a Deployment still runs one exact image. Image is
// named in full with its tag (`registry.example.com/team/api:1.4`); Registry is the RegistryCredential that pulls
// it, sealed to the Server's key (age, base64), or null for an image that needs none.
type ImageResolve struct {
	Image    string  `json:"image"`
	Registry *string `json:"registry"`
}

// ImageProblem says why a registry did not name a digest: it refused the credential (unauthorized), refused the
// repository (forbidden), has no such image (not_found), or did not answer from this Server (unreachable).
type ImageProblem string

const (
	ImageUnauthorized ImageProblem = "unauthorized"
	ImageForbidden    ImageProblem = "forbidden"
	ImageNotFound     ImageProblem = "not_found"
	ImageUnreachable  ImageProblem = "unreachable"
)

// ImageResolved answers ImageResolve (image.resolved.json): the digest the tag names, the top-level one (an index for
// a multi-architecture image), or why there is none, with the registry's own words in Error.
type ImageResolved struct {
	Digest  *string       `json:"digest"`
	Problem *ImageProblem `json:"problem"`
	Error   *string       `json:"error"`
}
