package image

import (
	"context"
	"errors"
	"fmt"
	"os"
	"strconv"
	"strings"
	"sync/atomic"
	"time"
)

const (
	// freezeLimit is the in-process watchdog: a filesystem frozen this long is thawed and the copy discarded.
	freezeLimit = 10 * time.Second
	// thawTimerDelay is the transient systemd timer's, outside the Agent, for an Agent killed mid-freeze.
	thawTimerDelay = "15s"
	// fsfreezeBinary is util-linux's, which the thaw service's ExecStop names by its full path.
	fsfreezeBinary = "/usr/sbin/fsfreeze"
)

// thawTimer is the systemd-run command line of the transient timer that stops the volume's thaw service
// thawTimerDelay after the freeze, which thaws it, for an Agent killed mid-freeze.
func thawTimer(volume string) []string {
	return []string{"--quiet", "--collect", "--unit=" + thawUnit(volume), "--on-active=" + thawTimerDelay,
		"--timer-property=AccuracySec=1s", "systemctl", "stop", thawServiceUnit(volume) + ".service"}
}

// thawService is the systemd-run command line of the transient service that thaws mountPoint as it stops. It is
// active from its start and stops when the thaw timer fires, when the Agent stops it after its own thaw (the "-"
// ignores fsfreeze's refusal of a filesystem that is not frozen), and first thing when the Server shuts down
// (Conflicts= and Before=shutdown.target), before the volume is unmounted (RequiresMountsFor=): shutdown stops the
// timer before it fires, and a process writing to a frozen filesystem hangs in D state and with it the shutdown.
func thawService(volume, mountPoint string) []string {
	return []string{"--quiet", "--collect", "--unit=" + thawServiceUnit(volume),
		"--property=Type=oneshot", "--property=RemainAfterExit=yes", "--property=DefaultDependencies=no",
		"--property=Conflicts=shutdown.target", "--property=Before=shutdown.target",
		"--property=RequiresMountsFor=" + mountPoint,
		`--property=ExecStop=-` + fsfreezeBinary + ` --unfreeze "` + mountPoint + `"`, "/bin/true"}
}

// whileFrozen runs while a volume is frozen, before its copy: nothing outside the tests, which stop the Agent there.
var whileFrozen = func() {}

// xfsIOHints are xfs_io's commands for the extent size hints; none when both are 0.
func xfsIOHints(extentSize, cowExtentSize int64) []string {
	var commands []string
	if extentSize > 0 {
		commands = append(commands, "-c", "extsize "+strconv.FormatInt(extentSize, 10))
	}
	if cowExtentSize > 0 {
		commands = append(commands, "-c", "cowextsize "+strconv.FormatInt(cowExtentSize, 10))
	}
	return commands
}

// makeImage creates a sparse image with its own XFS: the hints while the file is empty, then its length, then
// mkfs.xfs with reflink and 4096-byte sectors to match the loop device a mount attaches, its root owned by the
// format's owner through a proto file (mkfs.xfs -p), so nothing mounts it to change the owner.
func (s *Store) makeImage(ctx context.Context, path string, size int64, format Format) error {
	file, err := os.OpenFile(path, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
	if err != nil {
		return err
	}
	if err := file.Close(); err != nil {
		return err
	}
	extentSize := s.config.ExtentSizeHint
	if format.ExtentSizeHint > 0 {
		extentSize = format.ExtentSizeHint
	}
	if hints := xfsIOHints(extentSize, s.config.CowExtentSizeHint); len(hints) > 0 {
		if _, err := run(ctx, "xfs_io", append(hints, path)...); err != nil {
			return err
		}
	}
	if err := os.Truncate(path, size); err != nil {
		return err
	}
	args := []string{"-q", "-K", "-m", "reflink=1", "-s", "size=4096"}
	if format.Owner != nil {
		proto := path + ".proto"
		if err := os.WriteFile(proto, []byte(protoFile(*format.Owner)), 0o600); err != nil {
			return err
		}
		defer os.Remove(proto)
		args = append(args, "-p", proto)
	}
	if _, err := run(ctx, "mkfs.xfs", append(args, path)...); err != nil {
		return err
	}
	return syncFile(path)
}

// copyImage reflinks a source image to target, freezing the source volume's filesystem around the copy when it is
// mounted, so the copy is crash-consistent: what a power cut would have left. XFS writes its log out when
// it freezes, so the copy of a mounted volume mounts without a log replay. It answers how long writers waited.
func (s *Store) copyImage(ctx context.Context, source imageSource, target, purpose string) (freezeTiming, error) {
	mountPoint := ""
	if source.volume != "" {
		state, err := imageAttachment(ctx, source.image)
		if err != nil {
			return freezeTiming{}, err
		}
		if len(state.mounts) > 0 {
			mountPoint = state.mounts[0]
		}
	}
	if mountPoint == "" {
		if err := reflink(source.image, target); err != nil {
			return freezeTiming{}, err
		}
		return freezeTiming{}, syncFile(target)
	}
	timing, err := s.frozenReflink(ctx, source.volume, mountPoint, source.image, target)
	s.log.Info("froze a volume for a copy", "volume", source.volume, "for", purpose,
		"syncMicroseconds", timing.sync.Microseconds(), "blockedMicroseconds", timing.blocked.Microseconds(),
		"flushMicroseconds", timing.flush.Microseconds(), "error", err)
	if err != nil {
		return timing, err
	}
	// The copy's extents are fixed by FICLONE; making them durable needs no frozen source, so it runs after the thaw.
	return timing, syncFile(target)
}

// thawUnits are a volume's thaw timer and service, in the order they are stopped: the timer first, so it does not fire
// while the service stops.
func thawUnits(volume string) []string {
	return []string{thawUnit(volume) + ".timer", thawServiceUnit(volume) + ".service"}
}

// armThaws starts the thaw service and its timer, and answers what stops both once the Agent thawed. The units an
// earlier attempt left, from an Agent killed between arming and disarming, are stopped first: systemd-run refuses a
// unit name still loaded. Callers hold s.mu.
func (s *Store) armThaws(ctx context.Context, volume, mountPoint string) (func(), error) {
	s.clearThaws(ctx, volume)
	units := thawUnits(volume)
	disarm := func(armed []string) {
		for _, unit := range armed {
			if _, err := s.systemd(context.WithoutCancel(ctx), "systemctl", "stop", unit); err != nil {
				s.log.Warn("cannot stop a thaw unit", "unit", unit, "error", err)
			}
		}
	}
	if _, err := s.systemd(ctx, "systemd-run", thawService(volume, mountPoint)...); err != nil {
		return nil, fmt.Errorf("arming the thaw: %w", err)
	}
	if _, err := s.systemd(ctx, "systemd-run", thawTimer(volume)...); err != nil {
		disarm(units[1:])
		return nil, fmt.Errorf("arming the thaw timer: %w", err)
	}
	return func() { disarm(units) }, nil
}

// clearThaws stops a volume's thaw units that are loaded; stopping the service unfreezes the volume, which is harmless
// when it is not frozen. Callers hold s.mu, which every freeze of this process holds throughout, so what it stops is
// never a freeze under way.
func (s *Store) clearThaws(ctx context.Context, volume string) {
	for _, unit := range thawUnits(volume) {
		if _, err := s.systemd(ctx, "systemctl", "stop", unit); err != nil && !unitNotLoaded(err) {
			s.log.Warn("cannot stop a thaw unit an earlier attempt left", "unit", unit, "error", err)
		}
	}
}

// unitNotLoaded is systemctl's refusal to stop a unit it has not loaded: nothing to stop.
func unitNotLoaded(err error) bool {
	return strings.Contains(err.Error(), " not loaded")
}

// freezeTiming is how long a copy of a mounted volume took. sync is the syncfs before the freeze, while writers carry
// on. blocked is how long writers waited: from the start of FIFREEZE to the end of FITHAW. flush is the first part of
// it, FIFREEZE writing out what the sync left before the filesystem is frozen.
type freezeTiming struct{ sync, blocked, flush time.Duration }

// frozenReflink freezes the filesystem at mountPoint, reflinks source to target and thaws. A syncfs first writes the
// dirty data out while writers carry on, which keeps the blocked window short. Two thaws guard the freeze besides the
// normal one: transient systemd units outside the process (when configured), a timer and a thaw on shutdown, and an
// in-process watchdog at freezeLimit, after which the copy is discarded.
func (s *Store) frozenReflink(ctx context.Context, volume, mountPoint, source, target string) (freezeTiming, error) {
	if s.config.ThawTimer {
		disarm, err := s.armThaws(ctx, volume, mountPoint)
		if err != nil {
			return freezeTiming{}, err
		}
		defer disarm()
	}
	syncStart := time.Now()
	if err := syncFilesystem(mountPoint); err != nil {
		return freezeTiming{}, err
	}
	start := time.Now()
	thaw, err := freeze(mountPoint)
	if err != nil {
		return freezeTiming{}, err
	}
	flush := time.Since(start)
	var expired atomic.Bool
	watchdog := time.AfterFunc(freezeLimit, func() {
		expired.Store(true)
		if err := thaw(); err != nil {
			s.log.Error("the freeze watchdog could not thaw", "mount", mountPoint, "error", err)
		}
	})
	whileFrozen()
	cloneErr := reflink(source, target)
	watchdog.Stop()
	thawErr := thaw()
	timing := freezeTiming{sync: start.Sub(syncStart), blocked: time.Since(start), flush: flush}
	if expired.Load() {
		return timing, errors.Join(fmt.Errorf("the filesystem stayed frozen past %s; the copy is discarded", freezeLimit),
			removeIfExists(target))
	}
	return timing, errors.Join(cloneErr, thawErr)
}
