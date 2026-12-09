package runtime

import (
	"archive/tar"
	"compress/gzip"
	"context"
	"errors"
	"io"
	"io/fs"
	"log/slog"
	"mime"
	"net/http"
	pathpkg "path"
	"path/filepath"
	"strconv"
	"strings"

	v1 "github.com/fastploy/fastploy/agent/internal/proto/v1"
)

// errArchivesNeedLinux is what a Server other than Linux answers: a container's root is read through the kernel's
// openat2.
var errArchivesNeedLinux = errors.New("archives need Linux")

// archive serves containers/{id}/archive: a tar.gz of a file or directory as the running container sees it, read
// from its root on the host, so it needs nothing in the image.
func (s *Streams) archive(response http.ResponseWriter, request *http.Request, replica v1.Replica) {
	if !inEnvironment(response, request, replica) {
		return
	}
	path := request.URL.Query().Get("path")
	if !archivePath(path) {
		http.Error(response, "path is an absolute, clean path in the container.", http.StatusBadRequest)
		return
	}
	pid, ok := s.runningPID(response, replica.ID)
	if !ok {
		return
	}
	root := filepath.Join(s.Proc, strconv.Itoa(pid), "root")
	limited(s.archives, response, func() { s.serveArchive(response, request, root, path) })
}

// VolumeArchives reads a volume's files when no container binds it (agent/internal/volumes): a snapshot of it, staged
// read-only, which release unmounts and deletes; and a returned copy's image, which is never mounted.
type VolumeArchives interface {
	SnapshotForArchive(ctx context.Context, volume string) (root string, release func(), err error)
	OpenReturned(ctx context.Context, volume string) (image io.ReadCloser, sha256 string, err error)
}

// volumeArchive serves volumes/{volume}/archive: a tar.gz of a path in a volume of this Server, read from a snapshot
// taken for it, so the App need not run and nothing it writes meanwhile tears the archive.
func (s *Streams) volumeArchive(response http.ResponseWriter, request *http.Request, rest string) {
	volume, stream, found := strings.Cut(rest, "/")
	if !found || (stream != "archive" && stream != "returned") || !volumeName.MatchString(volume) {
		http.NotFound(response, request)
		return
	}
	if s.Volumes == nil {
		http.Error(response, "This Server cannot read volumes: its volume filesystem is not open.",
			http.StatusServiceUnavailable)
		return
	}
	if stream == "returned" {
		limited(s.archives, response, func() { s.returnedImage(response, request, volume) })
		return
	}
	path := request.URL.Query().Get("path")
	if path == "" {
		path = "/"
	}
	if !archivePath(path) {
		http.Error(response, "path is an absolute, clean path in the volume.", http.StatusBadRequest)
		return
	}
	limited(s.archives, response, func() {
		root, release, err := s.Volumes.SnapshotForArchive(request.Context(), volume)
		if err != nil {
			http.Error(response, "The volume could not be read: "+err.Error(), http.StatusConflict)
			return
		}
		defer release()
		s.serveArchive(response, request, root, path)
	})
}

// returnedImage serves volumes/{volume}/returned: a returned copy's image as it is kept, gzip-compressed, with its
// SHA-256 in X-Fastploy-Image-Sha256, which the image matches once decompressed. Nothing mounts it.
func (s *Streams) returnedImage(response http.ResponseWriter, request *http.Request, volume string) {
	image, sum, err := s.Volumes.OpenReturned(request.Context(), volume)
	if err != nil {
		http.Error(response, "The returned copy could not be read: "+err.Error(), http.StatusNotFound)
		return
	}
	defer image.Close()
	response.Header().Set("Content-Type", "application/gzip")
	response.Header().Set("Cache-Control", "no-store")
	response.Header().Set("X-Fastploy-Image-Sha256", sum)
	response.Header().Set("Content-Disposition",
		mime.FormatMediaType("attachment", map[string]string{"filename": volume + ".img.gz"}))
	compressed := gzip.NewWriter(response)
	_, err = io.Copy(compressed, image)
	if err == nil {
		err = compressed.Close()
	}
	if err != nil {
		if request.Context().Err() == nil {
			slog.Warn("a returned copy's download ended early", "volume", volume, "error", err)
		}
		panic(http.ErrAbortHandler)
	}
}

// archivePath says whether path is absolute and clean: no empty, "." or ".." element and no trailing slash.
func archivePath(path string) bool {
	return strings.HasPrefix(path, "/") && pathpkg.Clean(path) == path && !strings.ContainsRune(path, 0)
}

// serveArchive streams the archive as it walks. Once the answer started, an error cannot change its status: the
// connection is cut before the end of the archive, so the caller sees a truncated gzip.
func (s *Streams) serveArchive(response http.ResponseWriter, request *http.Request, root, path string) {
	source, err := openArchive(root, path)
	if err != nil {
		archiveError(response, err)
		return
	}
	defer source.close()
	response.Header().Set("Content-Type", "application/gzip")
	response.Header().Set("Cache-Control", "no-store")
	response.Header().Set("Content-Disposition",
		mime.FormatMediaType("attachment", map[string]string{"filename": archiveFilename(path)}))
	compressed := gzip.NewWriter(response)
	archive := tar.NewWriter(compressed)
	err = source.write(archive)
	if err == nil {
		err = archive.Close()
	}
	if err == nil {
		err = compressed.Close()
	}
	if err != nil {
		if request.Context().Err() == nil {
			slog.Warn("an archive ended early", "path", path, "error", err)
		}
		panic(http.ErrAbortHandler)
	}
}

func archiveFilename(path string) string {
	if path == "/" {
		return "root.tar.gz"
	}
	return pathpkg.Base(path) + ".tar.gz"
}

func archiveError(response http.ResponseWriter, err error) {
	switch {
	case errors.Is(err, fs.ErrNotExist):
		http.Error(response, "Nothing is at this path in the container.", http.StatusNotFound)
	case errors.Is(err, errArchivesNeedLinux):
		http.Error(response, "Archives need Linux.", http.StatusNotImplemented)
	default:
		http.Error(response, "The archive could not be read: "+err.Error(), http.StatusInternalServerError)
	}
}
