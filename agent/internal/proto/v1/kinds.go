package v1

import (
	"maps"
	"slices"
)

// Kind names a kind of work. The list is closed: src/shared/agent-protocol/v1/index.ts holds the same kinds, and
// kinds.json holds both to one list.
type Kind string

type kindSpec struct {
	// document kinds are desired-state documents with a revision; the others are operations.
	document bool
	// provisional kinds may still change; the others are frozen with protocol 1.
	provisional bool
	// capability is what an Agent must name in its hello for the control plane to send it the kind; empty for the
	// kinds every protocol 1 Agent runs. A payload may need more (src/shared/agent-protocol/v1/index.ts,
	// requiredCapabilities): blocking needs security.blocking, a boot kernel kernel.choice.
	capability Capability
	payload    func() any
	// result is the struct of the kind's result data, nil when its results carry none.
	result func() any
}

// One line per kind, alphabetical.
const (
	KindBuildCancel          Kind = "build.cancel"
	KindBuildRun             Kind = "build.run"
	KindBundleApply          Kind = "bundle.apply"
	KindCleanup              Kind = "cleanup"
	KindMeshConfig           Kind = "mesh.config"
	KindMeshProbe            Kind = "mesh.probe"
	KindNetConfig            Kind = "net.config"
	KindProxyConfig          Kind = "proxy.config"
	KindProxyUpgrade         Kind = "proxy.upgrade"
	KindReboot               Kind = "reboot"
	KindRegistryGC           Kind = "registry.gc"
	KindRuntimeCheck         Kind = "runtime.check"
	KindSecurityDesired      Kind = "security.desired"
	KindSecurityKeyRemoval   Kind = "security.keyRemoval"
	KindSecurityOperation    Kind = "security.operation"
	KindSecurityReport       Kind = "security.report"
	KindStorageCredentials   Kind = "storage.credentials"
	KindTaskCancel           Kind = "task.cancel"
	KindTaskRun              Kind = "task.run"
	KindTerminalOpen         Kind = "terminal.open"
	KindUpdate               Kind = "update"
	KindVolumeClone          Kind = "volume.clone"
	KindVolumeCreate         Kind = "volume.create"
	KindVolumeDelete         Kind = "volume.delete"
	KindVolumeQuarantine     Kind = "volume.quarantine"
	KindVolumeResize         Kind = "volume.resize"
	KindVolumeReturn         Kind = "volume.return"
	KindVolumeSnapshot       Kind = "volume.snapshot"
	KindVolumeSnapshotDelete Kind = "volume.snapshotDelete"
	KindVolumesCopy          Kind = "volumes.copy"
	KindVolumesGrow          Kind = "volumes.grow"
	KindWorkloadsDesired     Kind = "workloads.desired"
)

// One line per kind, alphabetical.
var kinds = map[Kind]kindSpec{
	KindBuildCancel: {provisional: true, capability: CapabilityBuilds, payload: func() any { return new(BuildCancel) }},
	KindBuildRun: {provisional: true, capability: CapabilityBuildsScoped, payload: func() any { return new(BuildRun) },
		result: func() any { return new(BuildResult) }},
	KindBundleApply: {document: true, capability: CapabilityBundle,
		payload: func() any { return new(BundleApply) }},
	KindCleanup: {capability: CapabilityCleanup, payload: func() any { return new(Cleanup) }},
	KindMeshConfig: {document: true, provisional: true, capability: CapabilityMesh,
		payload: func() any { return new(MeshConfig) }, result: func() any { return new(MeshConfigResult) }},
	KindMeshProbe: {provisional: true, capability: CapabilityMeshProbe, payload: func() any { return new(MeshProbe) }},
	KindNetConfig: {document: true, provisional: true, capability: CapabilityNet,
		payload: func() any { return new(NetConfig) }},
	KindProxyConfig: {document: true, provisional: true, capability: CapabilityProxy,
		payload: func() any { return new(ProxyConfig) }},
	KindProxyUpgrade: {provisional: true, capability: CapabilityProxyUpgrade,
		payload: func() any { return new(ProxyUpgrade) }},
	KindReboot: {provisional: true, capability: CapabilityReboot, payload: func() any { return new(Reboot) },
		result: func() any { return new(RebootResult) }},
	KindRegistryGC: {provisional: true, capability: CapabilityRegistry,
		payload: func() any { return new(RegistryGC) }},
	KindRuntimeCheck: {provisional: true, capability: CapabilityRuntimeCheck,
		payload: func() any { return new(RuntimeCheck) }},
	KindSecurityDesired: {document: true, payload: func() any { return new(SecurityDesired) },
		result: func() any { return new(SecurityDesiredResult) }},
	KindSecurityKeyRemoval: {capability: CapabilitySecurityKeyRemoval,
		payload: func() any { return new(SecurityKeyRemoval) },
		result:  func() any { return new(SecurityKeyRemovalResult) }},
	KindSecurityOperation: {payload: func() any { return new(SecurityOperation) }},
	KindSecurityReport: {capability: CapabilitySecurityReport,
		payload: func() any { return new(SecurityReportRequest) }},
	KindStorageCredentials: {document: true, provisional: true, capability: CapabilityStorageCredentials,
		payload: func() any { return new(StorageCredentials) }},
	KindTaskCancel: {provisional: true, capability: CapabilityTasks, payload: func() any { return new(TaskCancel) }},
	KindTaskRun: {provisional: true, capability: CapabilityTasks, payload: func() any { return new(TaskRun) },
		result: func() any { return new(TaskResult) }},
	KindTerminalOpen: {capability: CapabilityTerminal, payload: func() any { return new(TerminalOpen) }},
	KindUpdate:       {capability: CapabilityUpdate, payload: func() any { return new(Update) }},
	KindVolumeClone: {provisional: true, capability: CapabilityVolumeSnapshots,
		payload: func() any { return new(VolumeClone) }, result: func() any { return new(VolumeResult) }},
	KindVolumeCreate: {provisional: true, capability: CapabilityVolumeImages,
		payload: func() any { return new(VolumeCreate) }, result: func() any { return new(VolumeResult) }},
	KindVolumeDelete: {provisional: true, capability: CapabilityVolumeImages,
		payload: func() any { return new(VolumeDelete) }},
	KindVolumeQuarantine: {provisional: true, capability: CapabilityVolumeImages,
		payload: func() any { return new(VolumeQuarantine) }},
	KindVolumeResize: {provisional: true, capability: CapabilityVolumeImages,
		payload: func() any { return new(VolumeResize) }, result: func() any { return new(VolumeResult) }},
	KindVolumeReturn: {provisional: true, capability: CapabilityVolumeImages,
		payload: func() any { return new(VolumeReturn) }, result: func() any { return new(VolumeReturnResult) }},
	KindVolumeSnapshot: {provisional: true, capability: CapabilityVolumeSnapshots,
		payload: func() any { return new(VolumeSnapshot) }, result: func() any { return new(VolumeSnapshotResult) }},
	KindVolumeSnapshotDelete: {provisional: true, capability: CapabilityVolumeSnapshots,
		payload: func() any { return new(VolumeSnapshotDelete) }},
	KindVolumesCopy: {provisional: true, capability: CapabilityVolumes,
		payload: func() any { return new(VolumesCopy) }, result: func() any { return new(VolumesCopyResult) }},
	KindVolumesGrow: {provisional: true, capability: CapabilityVolumes,
		payload: func() any { return new(VolumesGrow) }},
	KindWorkloadsDesired: {document: true, provisional: true, capability: CapabilityWorkloads,
		payload: func() any { return new(WorkloadsDesired) }},
}

// Capability is what an Agent must name in its hello to be sent the kind, or "" when every protocol 1 Agent runs
// it.
func (k Kind) Capability() Capability {
	return kinds[k].capability
}

// Document says whether the kind is a desired-state document, with a revision; applying one again changes nothing.
func (k Kind) Document() bool {
	return kinds[k].document
}

// ProvisionalKinds lists the kinds that may still change, sorted.
func ProvisionalKinds() []Kind {
	var out []Kind
	for _, kind := range Kinds() {
		if kinds[kind].provisional {
			out = append(out, kind)
		}
	}
	return out
}

// Kinds lists every kind of work protocol 1 knows, sorted.
func Kinds() []Kind {
	return slices.Sorted(maps.Keys(kinds))
}
