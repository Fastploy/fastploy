package pages

import (
	"context"
	"fmt"
	"html/template"
	"log/slog"
	"net/http"
)

type contextKey struct{}

type errorResponse struct {
	StatusCode        int
	TemplateArguments any
}

var templates = template.Must(template.ParseFS(DefaultErrorPages, "*.html"))

// Unavailable is what the 503 page says: Stopped for an App its owner stopped, else that it can't take requests now.
type Unavailable struct {
	Stopped bool
}

// SetErrorResponse asks the error page middleware to answer with statusCode once the handler returns. Headers the
// handler set, such as Retry-After, go out with the page.
func SetErrorResponse(w http.ResponseWriter, r *http.Request, statusCode int, templateArguments any) {
	errorResp, ok := r.Context().Value(contextKey{}).(*errorResponse)
	if ok {
		errorResp.StatusCode = statusCode
		errorResp.TemplateArguments = templateArguments
	} else {
		// Fallback in case no middleware is present in the chain
		http.Error(w, http.StatusText(statusCode), statusCode)
	}
}

// Middleware renders the page of an error SetErrorResponse recorded, or a plain heading for a status without one.
func Middleware(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		errorResp, ok := r.Context().Value(contextKey{}).(*errorResponse)
		if !ok {
			errorResp = &errorResponse{}
			r = r.WithContext(context.WithValue(r.Context(), contextKey{}, errorResp))
		}

		next.ServeHTTP(w, r)

		if errorResp.StatusCode != 0 {
			respondWithErrorPage(w, errorResp.StatusCode, errorResp.TemplateArguments)
			errorResp.StatusCode = 0
		}
	})
}

func respondWithErrorPage(w http.ResponseWriter, statusCode int, templateArguments any) {
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	w.WriteHeader(statusCode)

	page := templates.Lookup(fmt.Sprintf("%d.html", statusCode))
	if page == nil {
		fmt.Fprintf(w, "<h1>%d %s</h1>", statusCode, http.StatusText(statusCode))
		return
	}

	if err := page.Execute(w, templateArguments); err != nil {
		slog.Error("Failed to render error page template", "name", page.Name(), "error", err)
	}
}
