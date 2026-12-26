"""Fills a stand-in for S3 (moto) with the buckets the notebooks open."""
import sys
from concurrent.futures import ThreadPoolExecutor

import boto3

s3 = boto3.client("s3", endpoint_url=sys.argv[1], region_name="us-east-1", aws_access_key_id="k", aws_secret_access_key="s")


def fill(bucket, keys):
    s3.create_bucket(Bucket=bucket)
    with ThreadPoolExecutor(16) as pool:
        list(pool.map(lambda k: s3.put_object(Bucket=bucket, Key=k, Body=b"x"), keys))


# More folders than one page at the root, and a folder with more files than one page.
fill("wide", [f"area-{i:04d}/data.csv" for i in range(1, 401)])
fill("deep", [f"daily/day-{i:04d}.csv" for i in range(1, 401)] + ["notes/readme.txt"])
# "bucket contains thousands of folders", and one folder of many files to search in.
fill("huge", [f"order-{i:04d}/data.csv" for i in range(1, 2301)])
fill("lookup", [f"daily/day-{i:04d}.csv" for i in range(1, 1001)] + [f"order-{i:04d}/item-{i:04d}.csv" for i in range(1, 1501)])
