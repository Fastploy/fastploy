// SPDX-License-Identifier: Apache-2.0
// Adapted from Databasus. Modified by Fastploy for immutable run specs and the
// provider-neutral blob Backend Interface.

package s3backend

import (
	"bytes"
	"context"
	"crypto/md5"
	"crypto/tls"
	"encoding/base64"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"strings"
	"time"

	"github.com/minio/minio-go/v7"
	"github.com/minio/minio-go/v7/pkg/credentials"

	"github.com/fastploy/fastploy/backup-runner/internal/blob"
)

type Config struct {
	Endpoint            string
	Region              string
	Bucket              string
	AccessKey           string
	SecretKey           string
	SessionToken        string
	UsePathStyle        bool
	StorageClass        string
	ConnectionTimeout   time.Duration
	ResponseTimeout     time.Duration
	TLSHandshakeTimeout time.Duration
}

type Backend struct {
	config Config
	client *minio.Client
	core   *minio.Core
}

func New(config Config) (*Backend, error) {
	if config.Bucket == "" {
		return nil, errors.New("S3 bucket is required")
	}
	if config.AccessKey == "" || config.SecretKey == "" {
		return nil, errors.New("S3 access key and secret key are required")
	}
	if config.Region == "" {
		config.Region = "us-east-1"
	}
	if config.ConnectionTimeout == 0 {
		config.ConnectionTimeout = 30 * time.Second
	}
	if config.ResponseTimeout == 0 {
		config.ResponseTimeout = 30 * time.Second
	}
	if config.TLSHandshakeTimeout == 0 {
		config.TLSHandshakeTimeout = 30 * time.Second
	}

	endpoint, secure := normalizeEndpoint(config.Endpoint, config.Region)
	lookup := minio.BucketLookupAuto
	if config.UsePathStyle {
		lookup = minio.BucketLookupPath
	}
	transport := &http.Transport{
		DialContext:           (&net.Dialer{Timeout: config.ConnectionTimeout}).DialContext,
		TLSHandshakeTimeout:   config.TLSHandshakeTimeout,
		ResponseHeaderTimeout: config.ResponseTimeout,
		IdleConnTimeout:       90 * time.Second,
		TLSClientConfig:       &tls.Config{MinVersion: tls.VersionTLS12},
	}
	options := &minio.Options{
		Creds:        credentials.NewStaticV4(config.AccessKey, config.SecretKey, config.SessionToken),
		Secure:       secure,
		Region:       config.Region,
		BucketLookup: lookup,
		Transport:    transport,
	}
	client, err := minio.New(endpoint, options)
	if err != nil {
		return nil, fmt.Errorf("create S3 client: %w", err)
	}
	core, err := minio.NewCore(endpoint, options)
	if err != nil {
		return nil, fmt.Errorf("create S3 multipart client: %w", err)
	}
	return &Backend{config: config, client: client, core: core}, nil
}

func (b *Backend) TestConnection(ctx context.Context) error {
	exists, err := b.client.BucketExists(ctx, b.config.Bucket)
	if err != nil {
		return fmt.Errorf("check S3 bucket: %w", err)
	}
	if !exists {
		return fmt.Errorf("S3 bucket %q does not exist", b.config.Bucket)
	}
	key := fmt.Sprintf("fastploy-connection-test-%d", time.Now().UnixNano())
	if err := b.PutObject(ctx, key, []byte("fastploy"), "text/plain"); err != nil {
		return fmt.Errorf("test S3 write: %w", err)
	}
	if err := b.DeleteObjects(ctx, []string{key}); err != nil {
		return fmt.Errorf("test S3 delete: %w", err)
	}
	return nil
}

func (b *Backend) PutObject(ctx context.Context, key string, data []byte, contentType string) error {
	options := minio.PutObjectOptions{
		ContentType:    contentType,
		StorageClass:   b.config.StorageClass,
		SendContentMd5: true,
	}
	if _, err := b.client.PutObject(ctx, b.config.Bucket, key, bytes.NewReader(data), int64(len(data)), options); err != nil {
		return fmt.Errorf("put S3 object %s: %w", key, err)
	}
	return nil
}

func (b *Backend) BeginMultipart(ctx context.Context, key string) (string, error) {
	uploadID, err := b.core.NewMultipartUpload(ctx, b.config.Bucket, key, b.putOptions())
	if err != nil {
		return "", fmt.Errorf("begin S3 multipart upload: %w", err)
	}
	return uploadID, nil
}

func (b *Backend) PutPart(
	ctx context.Context,
	key string,
	uploadID string,
	number int,
	data []byte,
) (string, error) {
	digest := md5.Sum(data)
	part, err := b.core.PutObjectPart(
		ctx,
		b.config.Bucket,
		key,
		uploadID,
		number,
		bytes.NewReader(data),
		int64(len(data)),
		minio.PutObjectPartOptions{Md5Base64: base64.StdEncoding.EncodeToString(digest[:])},
	)
	if err != nil {
		return "", fmt.Errorf("put S3 multipart part: %w", err)
	}
	return part.ETag, nil
}

func (b *Backend) CompleteMultipart(
	ctx context.Context,
	key string,
	uploadID string,
	parts []blob.CompletedPart,
) error {
	completed := make([]minio.CompletePart, 0, len(parts))
	for _, part := range parts {
		completed = append(completed, minio.CompletePart{PartNumber: part.Number, ETag: part.ETag})
	}
	if _, err := b.core.CompleteMultipartUpload(
		ctx,
		b.config.Bucket,
		key,
		uploadID,
		completed,
		b.putOptions(),
	); err != nil {
		return fmt.Errorf("complete S3 multipart upload: %w", err)
	}
	return nil
}

func (b *Backend) AbortMultipart(ctx context.Context, key, uploadID string) error {
	if err := b.core.AbortMultipartUpload(ctx, b.config.Bucket, key, uploadID); err != nil {
		return fmt.Errorf("abort S3 multipart upload: %w", err)
	}
	return nil
}

func (b *Backend) OpenObject(ctx context.Context, key string) (io.ReadCloser, error) {
	object, err := b.client.GetObject(ctx, b.config.Bucket, key, minio.GetObjectOptions{})
	if err != nil {
		return nil, fmt.Errorf("open S3 object %s: %w", key, err)
	}
	if _, err := object.Stat(); err != nil {
		_ = object.Close()
		if minio.ToErrorResponse(err).StatusCode == http.StatusNotFound {
			return nil, blob.ErrObjectNotFound
		}
		return nil, fmt.Errorf("stat S3 object %s: %w", key, err)
	}
	return object, nil
}

func (b *Backend) ObjectExists(ctx context.Context, key string) (bool, error) {
	_, err := b.client.StatObject(ctx, b.config.Bucket, key, minio.StatObjectOptions{})
	if err == nil {
		return true, nil
	}
	if minio.ToErrorResponse(err).StatusCode == http.StatusNotFound {
		return false, nil
	}
	return false, fmt.Errorf("stat S3 object %s: %w", key, err)
}

func (b *Backend) DeleteObjects(ctx context.Context, keys []string) error {
	objects := make(chan minio.ObjectInfo, len(keys))
	for _, key := range keys {
		objects <- minio.ObjectInfo{Key: key}
	}
	close(objects)
	var firstError error
	for result := range b.client.RemoveObjects(ctx, b.config.Bucket, objects, minio.RemoveObjectsOptions{}) {
		if result.Err != nil && firstError == nil {
			firstError = result.Err
		}
	}
	return firstError
}

func (b *Backend) ListObjects(ctx context.Context, prefix string) ([]string, error) {
	var keys []string
	for object := range b.client.ListObjects(ctx, b.config.Bucket, minio.ListObjectsOptions{Prefix: prefix, Recursive: true}) {
		if object.Err != nil {
			return nil, fmt.Errorf("list S3 objects under %s: %w", prefix, object.Err)
		}
		keys = append(keys, object.Key)
	}
	return keys, nil
}

func (b *Backend) putOptions() minio.PutObjectOptions {
	return minio.PutObjectOptions{StorageClass: b.config.StorageClass}
}

func normalizeEndpoint(endpoint, region string) (string, bool) {
	endpoint = strings.TrimSpace(endpoint)
	secure := true
	if value, ok := strings.CutPrefix(endpoint, "http://"); ok {
		endpoint = value
		secure = false
	} else if value, ok := strings.CutPrefix(endpoint, "https://"); ok {
		endpoint = value
	}
	endpoint = strings.TrimSuffix(endpoint, "/")
	if endpoint == "" {
		endpoint = fmt.Sprintf("s3.%s.amazonaws.com", region)
	}
	return endpoint, secure
}
