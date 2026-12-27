package volumes

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"time"

	v1 "github.com/fastploy/fastploy/agent/internal/proto/v1"
	"github.com/fastploy/fastploy/agent/internal/volumes/blocks"
	"github.com/fastploy/fastploy/agent/internal/volumes/image"
)

const (
	// smallRound is what a live copy may leave for the final one: a second or two between two Servers.
	smallRound = 64 << 20
	// comparedRound is the live round after which the receiver's whole image is compared with the snapshot sent: the
	// first that brought only changes. The comparing takes long, so at least one round follows.
	comparedRound = 2
	// maxLiveRounds bounds a live copy of a volume written about as fast as it is sent.
	maxLiveRounds = 12
	// unmountWait is how long a final copy waits for the volume's last container to let go of it.
	unmountWait = time.Minute
	unmountPoll = 50 * time.Millisecond
	// copyReport is how often a receiver's storage report follows its progress.
	copyReport = 5 * time.Second
	// copyExpiry is how long the snapshot a live copy left waits for its final one: past the control plane's wait for the
	// move's largest volume. The control plane deletes it sooner when the move ended otherwise.
	copyExpiry = maxCopy + 2*time.Hour
)

// Send sends a copy's volume (Copies.Images).
func (i *Images) Send(ctx context.Context, request v1.VolumesCopy, sender *blocks.Sender) (blocks.Summary, error) {
	store, err := i.Store(ctx)
	if err != nil {
		return blocks.Summary{}, err
	}
	i.setSending(request.Copy, true)
	defer i.setSending(request.Copy, false)
	if request.Stage == v1.CopyLive {
		return sendLive(ctx, store, request, sender)
	}
	return sendStopped(ctx, store, request, sender)
}

// sendLive sends snapshots of a volume its containers keep writing, each round what changed since the one before, until
// a round is small or they no longer shrink. The last snapshot stays: the final copy sends what changed since.
func sendLive(ctx context.Context, store *image.Store, request v1.VolumesCopy, sender *blocks.Sender) (
	sent blocks.Summary, err error) {
	forget := func(keep int) error {
		return store.ForgetCopy(context.WithoutCancel(ctx), request.Volume, request.Copy, keep)
	}
	if err := forget(0); err != nil {
		return blocks.Summary{}, err
	}
	defer func() {
		if err != nil {
			err = errors.Join(err, forget(0))
		}
	}()
	sender.GoOn = store.RoomToGoOn
	var before *image.State
	defer func() {
		if before != nil {
			before.Close()
		}
	}()
	for number := 1; ; number++ {
		state, err := store.SnapshotForCopy(ctx, request.Volume, request.Copy, number)
		if err != nil {
			return blocks.Summary{}, err
		}
		previous := sender.Sent().LastBytes
		err = sender.Round(ctx, number-1, state, state.Size, state.Since(before), number > comparedRound)
		if before != nil {
			before.Close()
		}
		before = state
		if err != nil {
			return blocks.Summary{}, err
		}
		if err := forget(number); err != nil {
			return blocks.Summary{}, err
		}
		if number == comparedRound {
			if err := sender.Compare(ctx, state, state.Size); err != nil {
				return blocks.Summary{}, err
			}
		}
		if number > comparedRound && lastLiveRound(number, previous, sender.Sent().LastBytes) {
			return sender.End(ctx)
		}
	}
}

// lastLiveRound is whether another round would leave no less: this one was small, or hardly smaller than the one before.
func lastLiveRound(number int, previous, last int64) bool {
	return last <= smallRound || number >= maxLiveRounds || number > comparedRound+1 && last > previous/4*3
}

// sendStopped sends a volume nothing mounts: what changed since a live copy's last snapshot, or all of it.
func sendStopped(ctx context.Context, store *image.Store, request v1.VolumesCopy, sender *blocks.Sender) (
	blocks.Summary, error) {
	state, err := openStopped(ctx, store, request.Volume)
	if err != nil {
		return blocks.Summary{}, err
	}
	defer state.Close()
	var before *image.State
	round := 0
	if request.Stage == v1.CopyFinal {
		if before, round, err = store.LastForCopy(request.Volume, request.Copy); err != nil {
			return blocks.Summary{}, err
		}
		defer before.Close()
	}
	if err := sender.Round(ctx, round, state, state.Size, state.Since(before), true); err != nil {
		return blocks.Summary{}, err
	}
	sent, err := sender.End(ctx)
	if err != nil {
		return blocks.Summary{}, err
	}
	if err := store.ForgetCopy(context.WithoutCancel(ctx), request.Volume, request.Copy, 0); err != nil {
		slog.Warn("a copy's snapshot stays until it expires", "volume", request.Volume, "error", err)
	}
	return sent, nil
}

// openStopped opens the volume once its last container let go of it: the control plane sends the copy as soon as the
// container stopped, which is before it is removed.
func openStopped(ctx context.Context, store *image.Store, volume string) (*image.State, error) {
	for deadline := time.Now().Add(unmountWait); ; {
		state, err := store.OpenForCopy(ctx, volume)
		if !errors.Is(err, image.ErrInUse) || time.Now().After(deadline) {
			return state, err
		}
		select {
		case <-ctx.Done():
			return nil, ctx.Err()
		case <-time.After(unmountPoll):
		}
	}
}

// Receive opens the volume a copy is written into (Copies.Images).
func (i *Images) Receive(ctx context.Context, request v1.VolumesCopy) (blocks.Target, func() error, func() error,
	error) {
	store, err := i.Store(ctx)
	if err != nil {
		return nil, nil, nil, err
	}
	received, err := store.Receive(request.Volume, request.Copy, request.SizeBytes, request.Stage != v1.CopyFinal)
	if err != nil {
		return nil, nil, nil, err
	}
	finish := func() error {
		if request.Stage == v1.CopyLive {
			return nil
		}
		if err := received.Finish(ctx, valueOrText(i.Copies, CopyDirectory), request.AppVolume); err != nil {
			return fmt.Errorf("the end of the copy: %w", err)
		}
		return nil
	}
	reporting, stop := context.WithCancel(ctx)
	go i.reportWhile(reporting)
	return received, finish, func() error {
		stop()
		// The control plane sends no delete of an image the last report lists mounted, as Finish left it.
		defer i.Changed()
		return received.Close()
	}, nil
}

// reportWhile keeps the storage report fresh during a copy: the dashboard reads its progress from the image's size.
func (i *Images) reportWhile(ctx context.Context) {
	ticker := time.NewTicker(copyReport)
	defer ticker.Stop()
	for {
		i.Changed()
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
		}
	}
}

func (i *Images) setSending(copy string, sending bool) {
	i.mu.Lock()
	defer i.mu.Unlock()
	if i.sending == nil {
		i.sending = map[string]bool{}
	}
	if !sending {
		delete(i.sending, copy)
		return
	}
	i.sending[copy] = true
}

// forgetOldCopies deletes the snapshots of moves that ended between their live and their final copy.
func (i *Images) forgetOldCopies(ctx context.Context, store *image.Store) {
	running := func(copy string) bool {
		i.mu.Lock()
		defer i.mu.Unlock()
		return i.sending[copy]
	}
	if err := store.ForgetOldCopies(ctx, i.Now().Add(-copyExpiry), running); err != nil {
		slog.Warn("the snapshots of moves that never ended stay", "error", err)
	}
}
