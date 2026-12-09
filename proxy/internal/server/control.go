package server

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"os"
	"sync"

	"github.com/fastploy/fastploy/proxy/internal/config"
)

const maxDocumentSize = 64 << 20

// Status is what the control socket reports: the process, the SHA-256 of the binary it runs, which the Agent waits
// for after an upgrade, the applied revision and every route's state.
type Status struct {
	PID          int           `json:"pid"`
	BinarySHA256 string        `json:"binarySHA256"`
	Revision     string        `json:"revision"`
	Routes       []RouteStatus `json:"routes"`
	TCPPorts     []int         `json:"tcpPorts"`
}

// controlHandler is the Agent's API on the local unix socket:
//
//	PUT /config  applies a document and answers with the applied revision (400 when it is invalid, 409 when it
//	             cannot be served, such as a certificate file that cannot be read)
//	GET /config  the applied document
//	GET /status  the applied revision, the routes with their targets' health, and the TCP ports
func (s *Server) controlHandler() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("PUT /config", func(w http.ResponseWriter, r *http.Request) {
		data, err := io.ReadAll(http.MaxBytesReader(w, r.Body, maxDocumentSize))
		if err != nil {
			writeError(w, http.StatusBadRequest, err)
			return
		}
		doc, err := config.Parse(data)
		if err != nil {
			writeError(w, http.StatusBadRequest, err)
			return
		}
		result, err := s.Apply(doc)
		if err != nil {
			writeError(w, http.StatusConflict, err)
			return
		}
		writeJSON(w, http.StatusOK, result)
	})
	mux.HandleFunc("GET /config", func(w http.ResponseWriter, r *http.Request) {
		doc := s.Document()
		if doc == nil {
			writeError(w, http.StatusNotFound, errors.New("no document applied yet"))
			return
		}
		writeJSON(w, http.StatusOK, doc)
	})
	mux.HandleFunc("GET /status", func(w http.ResponseWriter, r *http.Request) {
		writeJSON(w, http.StatusOK, s.Status())
	})
	return mux
}

func (s *Server) Status() Status {
	return Status{
		PID:          os.Getpid(),
		BinarySHA256: binarySHA256(),
		Revision:     s.Revision(),
		Routes:       s.router.Status(),
		TCPPorts:     s.tcp.Ports(),
	}
}

// binarySHA256 is the SHA-256 of the binary this process runs, read once from /proc/self/exe, which stays the file
// the process started from after another binary replaced it at its path; empty when it cannot be read.
var binarySHA256 = sync.OnceValue(func() string {
	file, err := os.Open("/proc/self/exe")
	if err != nil {
		return ""
	}
	defer file.Close()
	sum := sha256.New()
	if _, err := io.Copy(sum, file); err != nil {
		return ""
	}
	return hex.EncodeToString(sum.Sum(nil))
})

func writeJSON(w http.ResponseWriter, status int, value any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(value)
}

func writeError(w http.ResponseWriter, status int, err error) {
	writeJSON(w, status, map[string]string{"error": err.Error()})
}
