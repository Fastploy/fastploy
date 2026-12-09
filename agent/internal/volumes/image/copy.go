package image

import (
	"context"
	"errors"
	"fmt"
	"os"
	"strconv"
	"sync/atomic"
	"time"
)

const (
	// freezeLimit is the in-process watchdog: a filesystem frozen this long is thawed and the copy discarded.
	freezeLimit = 10 * time.Second
	// thawTimerDelay is the transient systemd timer's, outside the Agent, for an Agent killed mid-freeze.
	thawTimerDelay = "15s"
)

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

// freezeTiming is how long a copy of a mounted volume took. sync is the syncfs before the freeze, while writers carry
// on. blocked is how long writers waited: from the start of FIFREEZE to the end of FITHAW. flush is the first part of
// it, FIFREEZE writing out what the sync left before the filesystem is frozen.
type freezeTiming struct{ sync, blocked, flush time.Duration }

// frozenReflink freezes the filesystem at mountPoint, reflinks source to target and thaws. A syncfs first writes the
// dirty data out while writers carry on, which keeps the blocked window short. Two thaws guard the freeze besides the
// normal one: a transient systemd timer outside the process (when configured) and an in-process watchdog at
// freezeLimit, after which the copy is discarded.
func (s *Store) frozenReflink(ctx context.Context, volume, mountPoint, source, target string) (freezeTiming, error) {
	if s.config.ThawTimer {
		unit := thawUnit(volume)
		if _, err := run(ctx, "systemd-run", "--quiet", "--collect", "--unit="+unit, "--on-active="+thawTimerDelay,
			"--timer-property=AccuracySec=1s", "fsfreeze", "--unfreeze", mountPoint); err != nil {
			return freezeTiming{}, fmt.Errorf("arming the thaw timer: %w", err)
		}
		defer func() {
			if _, err := run(context.WithoutCancel(ctx), "systemctl", "stop", unit+".timer"); err != nil {
				s.log.Warn("cannot stop the thaw timer", "unit", unit, "error", err)
			}
		}()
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
