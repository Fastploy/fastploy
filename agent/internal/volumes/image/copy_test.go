package image

import (
	"slices"
	"testing"
)

func TestAFrozenVolumeIsThawedWhenTheServerShutsDown(t *testing.T) {
	args := thawService("vol-1", "/run/fastploy/volumes/vol-1")
	for _, want := range []string{
		"--unit=fastploy-frozen-vol-1",
		"--property=Type=oneshot",
		"--property=RemainAfterExit=yes",
		"--property=Conflicts=shutdown.target",
		"--property=Before=shutdown.target",
		"--property=RequiresMountsFor=/run/fastploy/volumes/vol-1",
		`--property=ExecStop=-/usr/sbin/fsfreeze --unfreeze "/run/fastploy/volumes/vol-1"`,
	} {
		if !slices.Contains(args, want) {
			t.Errorf("%s is missing from %q", want, args)
		}
	}
	if args[len(args)-1] != "/bin/true" {
		t.Errorf("the service's start is %q", args[len(args)-1])
	}
}

func TestAFrozenVolumeIsThawedByATimerWhenTheAgentDies(t *testing.T) {
	want := []string{"--quiet", "--collect", "--unit=fastploy-thaw-vol-1", "--on-active=15s",
		"--timer-property=AccuracySec=1s", "systemctl", "stop", "fastploy-frozen-vol-1.service"}
	if args := thawTimer("vol-1"); !slices.Equal(args, want) {
		t.Errorf("thawTimer = %q", args)
	}
}
