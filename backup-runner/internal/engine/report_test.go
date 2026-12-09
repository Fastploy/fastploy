// SPDX-License-Identifier: Apache-2.0

package engine

import (
	"context"
	"testing"

	"github.com/fastploy/fastploy/backup-runner/internal/pipeline"
)

func TestCollectRestoreReportParsesBoundedDatabaseStats(t *testing.T) {
	report, err := CollectRestoreReport(context.Background(), pipeline.Command{
		Binary: "/bin/sh",
		Args:   []string{"-c", "printf '2\\t17\\t4096\\n'"},
	})
	if err != nil {
		t.Fatal(err)
	}
	if report.SchemaCount != 2 || report.TableCount != 17 || report.RestoredSizeBytes != 4096 {
		t.Fatalf("unexpected report: %+v", report)
	}
}

func TestCollectRestoreReportRejectsMalformedOutput(t *testing.T) {
	_, err := CollectRestoreReport(context.Background(), pipeline.Command{
		Binary: "/bin/sh",
		Args:   []string{"-c", "printf 'not-a-report'"},
	})
	if err == nil {
		t.Fatal("malformed report was accepted")
	}
}
