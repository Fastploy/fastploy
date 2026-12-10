// SPDX-License-Identifier: Apache-2.0

package engine

import (
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"strconv"
	"strings"

	"github.com/fastploy/fastploy/backup-runner/internal/diskfull"
	"github.com/fastploy/fastploy/backup-runner/internal/pipeline"
)

type RestoreReport struct {
	SchemaCount       int
	TableCount        int
	RestoredSizeBytes int64
}

// EmptyDatabase runs the plan's command that empties the database before a restore, when it has one.
func EmptyDatabase(ctx context.Context, command pipeline.Command) error {
	if command.Binary == "" {
		return nil
	}
	process := exec.CommandContext(ctx, command.Binary, command.Args...)
	process.Env = append(os.Environ(), command.Env...)
	process.Dir = command.Dir
	if output, err := process.CombinedOutput(); err != nil {
		failure := fmt.Errorf("emptying the database before the restore failed: %w: %s", err, strings.TrimSpace(string(output)))
		return diskfull.Explain(failure, string(output))
	}
	return nil
}

// CollectExtensions lists a database's extensions by name, or none for an engine without a command for them.
func CollectExtensions(ctx context.Context, command pipeline.Command) ([]string, error) {
	if command.Binary == "" {
		return nil, nil
	}
	process := exec.CommandContext(ctx, command.Binary, command.Args...)
	process.Env = append(os.Environ(), command.Env...)
	process.Dir = command.Dir
	output, err := process.Output()
	if err != nil {
		return nil, errors.New("database extension listing failed")
	}
	extensions := []string{}
	for _, name := range strings.Split(strings.TrimSpace(string(output)), ",") {
		if name != "" {
			extensions = append(extensions, name)
		}
	}
	return extensions, nil
}

func CollectRestoreReport(ctx context.Context, command pipeline.Command) (RestoreReport, error) {
	if command.Binary == "" {
		return RestoreReport{}, nil
	}
	process := exec.CommandContext(ctx, command.Binary, command.Args...)
	process.Env = append(os.Environ(), command.Env...)
	process.Dir = command.Dir
	output, err := process.Output()
	if err != nil {
		return RestoreReport{}, errors.New("database restore report failed")
	}
	fields := strings.Fields(strings.TrimSpace(string(output)))
	if len(fields) != 3 {
		return RestoreReport{}, errors.New("database restore report is invalid")
	}
	schemas, schemaErr := strconv.Atoi(fields[0])
	tables, tableErr := strconv.Atoi(fields[1])
	size, sizeErr := strconv.ParseInt(fields[2], 10, 64)
	if schemaErr != nil || tableErr != nil || sizeErr != nil || schemas < 0 || tables < 0 || size < 0 {
		return RestoreReport{}, errors.New("database restore report is invalid")
	}
	return RestoreReport{SchemaCount: schemas, TableCount: tables, RestoredSizeBytes: size}, nil
}
