package v1

// Capability names something an Agent can do. Features are gated on capabilities only, never on version strings
// or on a route answering 404. The list is closed: src/shared/agent-protocol/v1/capabilities.ts holds the
// same names, and capabilities.json holds both to one list.
type Capability string

// One line per capability, alphabetical.
const (
	CapabilityBuilds                Capability = "builds"
	CapabilityBuildsScoped          Capability = "builds.scoped"
	CapabilityBundle                Capability = "bundle"
	CapabilityCleanup               Capability = "cleanup"
	CapabilityKernelChoice          Capability = "kernel.choice"
	CapabilityMesh                  Capability = "mesh"
	CapabilityMeshHub               Capability = "mesh.hub"
	CapabilityMeshProbe             Capability = "mesh.probe"
	CapabilityNet                   Capability = "net"
	CapabilityProxy                 Capability = "proxy"
	CapabilityProxyStopped          Capability = "proxy.stopped"
	CapabilityProxyUpgrade          Capability = "proxy.upgrade"
	CapabilityReboot                Capability = "reboot"
	CapabilityRegistry              Capability = "registry"
	CapabilityRuntimeCheck          Capability = "runtime.check"
	CapabilityRuntimeStreams        Capability = "runtime.streams"
	CapabilitySecurityBlocking      Capability = "security.blocking"
	CapabilitySecurityCountryRanges Capability = "security.countryRanges"
	CapabilitySecurityKeyRemoval    Capability = "security.keyRemoval"
	CapabilitySecurityReport        Capability = "security.report"
	CapabilitySecuritySigninWatch   Capability = "security.signinWatch"
	CapabilityStorageCredentials    Capability = "storage.credentials"
	CapabilityTasks                 Capability = "tasks"
	CapabilityTasksSidecarVolumes   Capability = "tasks.sidecarVolumes"
	CapabilityTasksSidecars         Capability = "tasks.sidecars"
	CapabilityUpdate                Capability = "update"
	CapabilityVolumeCloneReplaces   Capability = "volume.cloneReplaces"
	CapabilityVolumeCopy            Capability = "volume.copy"
	CapabilityVolumeCopyAppVolume   Capability = "volume.copyAppVolume"
	CapabilityVolumeGrowth          Capability = "volume.growth"
	CapabilityVolumeImages          Capability = "volume.images"
	CapabilityVolumeSnapshots       Capability = "volume.snapshots"
	CapabilityWALStreams            Capability = "wal.streams"
	CapabilityWorkloads             Capability = "workloads"
)

// Capabilities is every capability protocol 1 knows, in the order of the constants above.
var Capabilities = []Capability{
	CapabilityBuilds,
	CapabilityBuildsScoped,
	CapabilityBundle,
	CapabilityCleanup,
	CapabilityKernelChoice,
	CapabilityMesh,
	CapabilityMeshHub,
	CapabilityMeshProbe,
	CapabilityNet,
	CapabilityProxy,
	CapabilityProxyStopped,
	CapabilityProxyUpgrade,
	CapabilityReboot,
	CapabilityRegistry,
	CapabilityRuntimeCheck,
	CapabilityRuntimeStreams,
	CapabilitySecurityBlocking,
	CapabilitySecurityCountryRanges,
	CapabilitySecurityKeyRemoval,
	CapabilitySecurityReport,
	CapabilitySecuritySigninWatch,
	CapabilityStorageCredentials,
	CapabilityTasks,
	CapabilityTasksSidecarVolumes,
	CapabilityTasksSidecars,
	CapabilityUpdate,
	CapabilityVolumeCloneReplaces,
	CapabilityVolumeCopy,
	CapabilityVolumeCopyAppVolume,
	CapabilityVolumeGrowth,
	CapabilityVolumeImages,
	CapabilityVolumeSnapshots,
	CapabilityWALStreams,
	CapabilityWorkloads,
}

// Known says whether c is one of Capabilities.
func (c Capability) Known() bool {
	for _, known := range Capabilities {
		if c == known {
			return true
		}
	}
	return false
}
