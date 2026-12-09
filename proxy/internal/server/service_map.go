package server

import (
	"net"
	"net/http"
	"path"
	"slices"
	"strings"
)

const (
	rootPath = "/"
)

type pathBinding struct {
	pathPrefix string
	service    *Service
}

type requestServiceMap map[string][]*pathBinding

// ServiceMap finds the route for a request: the exact host, then a one-label wildcard, then the longest path
// prefix within that host.
type ServiceMap struct {
	services          map[string]*Service
	requestServiceMap requestServiceMap
}

func NewServiceMap() *ServiceMap {
	return &ServiceMap{
		services:          map[string]*Service{},
		requestServiceMap: requestServiceMap{},
	}
}

func (m *ServiceMap) Get(id string) *Service {
	return m.services[id]
}

func (m *ServiceMap) Set(service *Service) {
	m.services[service.route.ID] = service
	m.updateRequestServiceMap()
}

func (m *ServiceMap) All() []*Service {
	all := make([]*Service, 0, len(m.services))
	for _, service := range m.services {
		all = append(all, service)
	}
	slices.SortFunc(all, func(a, b *Service) int { return strings.Compare(a.route.ID, b.route.ID) })
	return all
}

func (m *ServiceMap) ServiceForHost(host string) *Service {
	service, _ := m.serviceFor(host, rootPath)
	return service
}

func (m *ServiceMap) ServiceForRequest(req *http.Request) (*Service, string) {
	return m.serviceFor(RequestHost(req), CleanRequestPath(req.URL.Path))
}

// RequestHost is the request's host in lower case, without a port or a final dot.
func RequestHost(req *http.Request) string {
	host := req.Host

	if strings.Index(host, ":") > 0 || strings.HasPrefix(host, "[") {
		splitHost, _, err := net.SplitHostPort(host)
		if err == nil {
			host = splitHost
		}
	}

	return strings.ToLower(strings.TrimSuffix(host, "."))
}

func CleanRequestPath(requestPath string) string {
	if !strings.HasPrefix(requestPath, "/") {
		return requestPath
	}

	cleaned := path.Clean(requestPath)
	if strings.HasSuffix(requestPath, "/") && cleaned != rootPath {
		cleaned += "/"
	}
	return cleaned
}

func (m *ServiceMap) serviceFor(host, path string) (*Service, string) {
	bindings := m.bindingsForHost(host)
	if bindings == nil {
		return nil, ""
	}

	for _, binding := range bindings {
		if strings.HasPrefix(EnsureTrailingSlash(path), EnsureTrailingSlash(binding.pathPrefix)) {
			return binding.service, binding.pathPrefix
		}
	}

	return nil, ""
}

func (m *ServiceMap) bindingsForHost(host string) []*pathBinding {
	bindings, ok := m.requestServiceMap[host]
	if ok {
		return bindings
	}

	sep := strings.Index(host, ".")
	if sep > 0 {
		return m.requestServiceMap["*"+host[sep:]]
	}

	return nil
}

func (m *ServiceMap) updateRequestServiceMap() {
	requestServiceMap := requestServiceMap{}

	for _, service := range m.services {
		host := service.route.Host
		requestServiceMap[host] = append(requestServiceMap[host], &pathBinding{pathPrefix: service.route.PathPrefix, service: service})
	}

	for _, bindings := range requestServiceMap {
		slices.SortFunc(bindings, func(a, b *pathBinding) int { return len(b.pathPrefix) - len(a.pathPrefix) })
	}

	m.requestServiceMap = requestServiceMap
}

func EnsureTrailingSlash(path string) string {
	if !strings.HasSuffix(path, "/") {
		return path + "/"
	}
	return path
}
