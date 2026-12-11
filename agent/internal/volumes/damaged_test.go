package volumes

import (
	"strings"
	"testing"
)

// eachDamage runs test on a made Server, loop or device, whose record is each thing a power cut or a failing disk
// leaves of it, with the install's choices kept beside it.
func eachDamage(t *testing.T, test func(t *testing.T, server *fakeServer, choice Choice)) {
	t.Helper()
	for target, made := range map[string]struct {
		server  func() *fakeServer
		choice  Choice
		choices string
	}{
		"loop":   {newLoopServer, Choice{Builds: true}, `{"builds":true}`},
		"device": {func() *fakeServer { return newDeviceServer() }, Choice{Device: testDevice}, `{"volumeDevice":"` + testDevice + `"}`},
	} {
		for name, content := range map[string]string{"empty": "", "truncated": `{"device":"/dev/di`,
			"garbage": strings.Repeat("\x00", 64)} {
			t.Run(target+"/"+name, func(t *testing.T) {
				server := made.server()
				if _, err := server.volumes().Install(ctx, made.choice); err != nil {
					t.Fatal(err)
				}
				server.files[server.paths.Choices] = made.choices
				server.files[server.paths.State] = content
				server.mutations()
				test(t, server, made.choice)
				if ran := server.mutations(); formats(ran) != 0 {
					t.Errorf("formatted the volume filesystem: %v", ran)
				}
			})
		}
	}
}

// A boot mounts the filesystem whose record is damaged, from the install's choices, and writes the record again.
func TestABootWithADamagedRecordMountsTheFilesystemItNamed(t *testing.T) {
	eachDamage(t, func(t *testing.T, server *fakeServer, choice Choice) {
		server.loops, server.mounts = map[string]*fakeLoop{}, map[string]string{}
		if err := server.volumes().Boot(ctx); err != nil {
			t.Fatal(err)
		}
		if server.mounts[server.paths.Mount] == "" {
			t.Fatal("nothing is mounted")
		}
		if got, err := server.volumes().state(); err != nil || got != choice || !IsMade([]byte(server.files[server.paths.State])) {
			t.Fatalf("recorded %+v, %v: %q", got, err, server.files[server.paths.State])
		}
		if _, ok := ChoiceOf([]byte(server.files[server.paths.State])); !ok {
			t.Error("the record is still damaged")
		}
		if facts := server.volumes().Facts(ctx); facts == nil || facts.Error != nil {
			t.Errorf("facts %+v", facts)
		}
	})
}

// Install and repair keep the filesystem whose record is damaged and write the record again; the preflight takes it
// for made, since nothing may format what it might hold.
func TestRepairWithADamagedRecordKeepsTheFilesystem(t *testing.T) {
	eachDamage(t, func(t *testing.T, server *fakeServer, choice Choice) {
		if !IsMade([]byte(server.files[server.paths.State])) {
			t.Error("the preflight takes the target for free")
		}
		if _, err := server.volumes().Install(ctx, choice); err != nil {
			t.Fatal(err)
		}
		if installed, err := server.volumes().Installed(ctx, choice); err != nil || !installed {
			t.Fatalf("installed %v, %v", installed, err)
		}
	})
}

// Without the install's choices either, the loop file says where the volumes are; on a Server without one nothing
// does, and the boot says so instead of guessing a device.
func TestADamagedRecordWithoutTheChoicesNeedsTheLoopFile(t *testing.T) {
	server := newLoopServer()
	if _, err := server.volumes().Install(ctx, Choice{}); err != nil {
		t.Fatal(err)
	}
	server.files[server.paths.State] = ""
	if err := server.volumes().Boot(ctx); err != nil {
		t.Fatal(err)
	}
	server = newDeviceServer()
	if _, err := server.volumes().Install(ctx, Choice{Device: testDevice}); err != nil {
		t.Fatal(err)
	}
	server.files[server.paths.State] = ""
	if err := server.volumes().Boot(ctx); err == nil || !strings.Contains(err.Error(), "the install's choices") {
		t.Fatalf("error %v", err)
	}
}
