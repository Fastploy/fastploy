package middleware

import (
	"bufio"
	"errors"
	"net"
	"net/http"
)

// securityHeaders are the security headers Fastploy sends; HSTS goes out on HTTPS only.
var securityHeaders = map[string]string{
	"X-Content-Type-Options": "nosniff",
	"Referrer-Policy":        "strict-origin-when-cross-origin",
	"X-Frame-Options":        "SAMEORIGIN",
}

const hsts = "max-age=31536000"

// SecurityHeaders sets the headers on every response, replacing the App's own values, and before the handler
// runs too, so an error page the proxy renders carries them.
func SecurityHeaders(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		setSecurityHeaders(w.Header(), r.TLS != nil)
		next.ServeHTTP(&headerWriter{ResponseWriter: w, tls: r.TLS != nil}, r)
	})
}

func setSecurityHeaders(header http.Header, tls bool) {
	for name, value := range securityHeaders {
		header.Set(name, value)
	}
	if tls {
		header.Set("Strict-Transport-Security", hsts)
	}
}

type headerWriter struct {
	http.ResponseWriter
	tls     bool
	written bool
}

func (w *headerWriter) WriteHeader(statusCode int) {
	if !w.written && statusCode >= 200 {
		w.written = true
		setSecurityHeaders(w.Header(), w.tls)
	}
	w.ResponseWriter.WriteHeader(statusCode)
}

func (w *headerWriter) Write(b []byte) (int, error) {
	if !w.written {
		w.WriteHeader(http.StatusOK)
	}
	return w.ResponseWriter.Write(b)
}

func (w *headerWriter) Flush() {
	if flusher, ok := w.ResponseWriter.(http.Flusher); ok {
		flusher.Flush()
	}
}

func (w *headerWriter) Hijack() (net.Conn, *bufio.ReadWriter, error) {
	hijacker, ok := w.ResponseWriter.(http.Hijacker)
	if !ok {
		return nil, nil, errors.New("ResponseWriter does not implement http.Hijacker")
	}
	return hijacker.Hijack()
}

func (w *headerWriter) Unwrap() http.ResponseWriter {
	return w.ResponseWriter
}
