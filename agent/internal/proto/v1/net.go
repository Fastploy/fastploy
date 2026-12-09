package v1

// NetConfig is the network document: every private address of the Compute, its isolation and
// its Apps' public TCP and UDP ports, revisioned per Server (work.net.config.json). The Agent keeps the last one on
// disk, so its resolver answers, its private addresses and public ports translate and its Traffic rules hold with the
// control plane away.
//
// Servers are the Compute's Servers with the Apps role and their wg0 addresses: every one but the Server itself is its
// takeover set, which it probes over wg0. Moved lists every fenceable workload moved away from a Server that has not
// acknowledged the move yet, so a member answers that Server's probe with it.
type NetConfig struct {
	Addresses []PrivateAddress `json:"addresses"`
	Isolation Isolation        `json:"isolation"`
	Ports     []PublicPort     `json:"ports"`
	Servers   []LeaseMember    `json:"servers"`
	Moved     []MovedWorkload  `json:"moved"`
}

// LeaseMember is a Server with the Apps role and its address on wg0.
type LeaseMember struct {
	Server  string `json:"server"`
	Address string `json:"address"`
}

// MovedWorkload is a fenceable workload moved away from From, at the epoch the move raised it to.
type MovedWorkload struct {
	Workload string `json:"workload"`
	From     string `json:"from"`
	Epoch    int64  `json:"epoch"`
}

// PublicPort is an App public port: a number on every entrance's addresses, over TCP or UDP,
// translated to Target on one of the endpoints of the App's private address Address. With KeepClientAddress the App
// sees each visitor's own address and only this Server's endpoints answer; otherwise any endpoint does, and one on
// another Server sees the entrance's mesh address.
type PublicPort struct {
	Port              int    `json:"port"`
	Protocol          string `json:"protocol"`
	Address           string `json:"address"`
	Target            int    `json:"target"`
	KeepClientAddress bool   `json:"keepClientAddress"`
}

// PrivateAddress is an App's stable virtual address in 10.43.0.0/16, or its connection pooler's. Names resolve to it,
// only for containers of its Environment: `svc-<appId>` and the App's Stack aliases, or `svc-pgb-<appId>`. A
// connection to it goes to one of Endpoints, the addresses of the ready Replicas (or poolers) on any Server of the
// Compute; with none, it is refused.
type PrivateAddress struct {
	Address     string   `json:"address"`
	App         string   `json:"app"`
	Environment string   `json:"environment"`
	Names       []string `json:"names"`
	Endpoints   []string `json:"endpoints"`
}

// Isolation is who may talk to whom on the container network: every App's Traffic rules, every container of the Compute
// with its identity, the Servers' gateways (the proxy and other processes on a Server reach containers from them) and
// the registry builds push to. Nothing crosses Environments.
type Isolation struct {
	Apps     []TrafficRules `json:"apps"`
	Members  []Member       `json:"members"`
	Hosts    []string       `json:"hosts"`
	Registry []string       `json:"registry"`
}

// The Traffic rules: what an App admits (Inbound) and reaches (Outbound).
const (
	TrafficAllowAll        = "ALLOW_ALL"
	TrafficInternetOnly    = "INTERNET_ONLY"
	TrafficEnvironmentOnly = "ENVIRONMENT_ONLY"
	TrafficDenyAll         = "DENY_ALL"
)

// TrafficRules are an App's rules. Peers, when not null, narrows its Environment to those Apps (and their tasks and
// poolers). Ports are its TCP and UDP ports open to anyone; ProxyPorts the ports the proxy reaches whatever Inbound
// says (a public database's). Pooler is its connection pooler's, a PostgreSQL App's with pooling on.
type TrafficRules struct {
	App         string     `json:"app"`
	Environment string     `json:"environment"`
	Inbound     string     `json:"inbound"`
	Outbound    string     `json:"outbound"`
	Peers       *[]string  `json:"peers"`
	Ports       []OpenPort `json:"ports"`
	ProxyPorts  []int      `json:"proxyPorts"`
	Pooler      *Pooler    `json:"pooler"`
}

// OpenPort is a container port and its protocol, TCP or UDP.
type OpenPort struct {
	Port     int    `json:"port"`
	Protocol string `json:"protocol"`
}

// Pooler is a database's connection pooler: the ports it serves, the database's port it reaches, and the port the
// proxy reaches it on while the database is public (null otherwise).
type Pooler struct {
	Ports    []int `json:"ports"`
	Database int   `json:"database"`
	Public   *int  `json:"public"`
}

// Member is a container of the Compute: its address, the App and Environment it belongs to, and its role.
type Member struct {
	Address     string `json:"address"`
	App         string `json:"app"`
	Environment string `json:"environment"`
	Role        string `json:"role"`
}

// The roles of a Member: a Replica of the App, one of its tasks (a pre-deploy step, a Cron job, a command), its
// connection pooler, one of its backups, or one of its builds.
const (
	RoleApp    = "APP"
	RoleTask   = "TASK"
	RolePooler = "POOLER"
	RoleBackup = "BACKUP"
	RoleBuild  = "BUILD"
)
