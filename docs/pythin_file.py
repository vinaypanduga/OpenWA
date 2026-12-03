"""Compare record IDs between Supabase PostgreSQL and BigQuery tables."""

import json
import os
from pathlib import Path
from urllib.error import HTTPError
from urllib.parse import quote
from urllib.request import Request, urlopen

import pandas as pd
from google.cloud import bigquery
from google.oauth2 import service_account


BIGQUERY_PROJECT_ID = "chimple-prod"
BIGQUERY_DATASET_ID = "public"
TABLES = ("class_user", "result", "assignment")
SUPABASE_PAGE_SIZE = 1_000
DEFAULT_SERVICE_ACCOUNT_FILE = Path(__file__).resolve().parent.parent / "service-account.json"
SERVICE_ACCOUNT_FILE = Path(
    os.environ.get("GOOGLE_APPLICATION_CREDENTIALS", str(DEFAULT_SERVICE_ACCOUNT_FILE))
).expanduser()

# Set these before running the script. Never commit the service-role key.
# export SUPABASE_URL='https://YOUR_PROJECT_REF.supabase.co'
# export SUPABASE_SERVICE_ROLE_KEY='YOUR_SERVICE_ROLE_KEY'
SUPABASE_URL = 'https://db.chimple.net'
SUPABASE_SERVICE_ROLE_KEY = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6Inl3a2N6eHdkeGJ4bGZ0YnR3dWVkIiwicm9sZSI6InNlcnZpY2Vfcm9sZSIsImlhdCI6MTczNDY3MTEzMCwiZXhwIjoyMDUwMjQ3MTMwfQ.DJfyem2S3LnX6GHrsaeOai6BJzGTc_PpaFqBt8Ai3hI'


def authenticate_in_colab() -> None:
    """Open the Google authentication prompt only when running in Colab."""
    try:
        from google.colab import auth  # type: ignore[import-not-found]
    except ImportError:
        return

    auth.authenticate_user()


def fetch_supabase_ids(table: str) -> set[str]:
    """Read every non-null ID from a Supabase table through paginated REST calls."""
    encoded_table = quote(table, safe="")
    endpoint = f"{SUPABASE_URL}/rest/v1/{encoded_table}?select=id&order=id.asc"
    ids: set[str] = set()
    offset = 0

    while True:
        request = Request(
            endpoint,
            headers={
                "apikey": SUPABASE_SERVICE_ROLE_KEY,
                "Authorization": f"Bearer {SUPABASE_SERVICE_ROLE_KEY}",
                "Accept": "application/json",
                "Range-Unit": "items",
                "Range": f"{offset}-{offset + SUPABASE_PAGE_SIZE - 1}",
            },
        )

        try:
            with urlopen(request, timeout=60) as response:
                rows = json.load(response)
        except HTTPError as error:
            details = error.read().decode("utf-8", errors="replace")
            raise RuntimeError(
                f"Supabase request failed for table '{table}' "
                f"with HTTP {error.code}: {details}"
            ) from error

        if not isinstance(rows, list):
            raise RuntimeError(f"Unexpected Supabase response for table '{table}'")

        ids.update(str(row["id"]) for row in rows if row.get("id") is not None)

        if len(rows) < SUPABASE_PAGE_SIZE:
            break

        offset += len(rows)

    return ids


def fetch_bigquery_ids(client: bigquery.Client, table: str) -> set[str]:
    """Read all non-null IDs from one BigQuery table."""
    query = f"""
        SELECT CAST(id AS STRING) AS id
        FROM `{BIGQUERY_PROJECT_ID}.{BIGQUERY_DATASET_ID}.{table}`
        WHERE id IS NOT NULL
    """
    dataframe = client.query(query).to_dataframe()
    return set(dataframe["id"].dropna().astype(str))


def create_bigquery_client() -> bigquery.Client:
    """Create a BigQuery client from the configured service-account JSON file."""
    if not SERVICE_ACCOUNT_FILE.is_file():
        raise RuntimeError(
            "BigQuery credentials were not found. Expected service-account.json at "
            f"'{DEFAULT_SERVICE_ACCOUNT_FILE}', or set GOOGLE_APPLICATION_CREDENTIALS "
            "to the correct JSON file path."
        )

    credentials = service_account.Credentials.from_service_account_file(
        SERVICE_ACCOUNT_FILE,
        scopes=["https://www.googleapis.com/auth/cloud-platform"],
    )
    return bigquery.Client(project=BIGQUERY_PROJECT_ID, credentials=credentials)


def build_mismatch_dataframe(
    only_bigquery: list[str],
    only_supabase: list[str],
) -> pd.DataFrame:
    """Create two equally sized columns containing the mismatched IDs."""
    row_count = max(len(only_bigquery), len(only_supabase))
    return pd.DataFrame(
        {
            "in_bigquery_not_in_supabase": only_bigquery
            + [None] * (row_count - len(only_bigquery)),
            "in_supabase_not_in_bigquery": only_supabase
            + [None] * (row_count - len(only_supabase)),
        }
    )


def main() -> None:
    if not SUPABASE_URL or not SUPABASE_SERVICE_ROLE_KEY:
        raise RuntimeError(
            "SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY must both be set."
        )

    authenticate_in_colab()
    bigquery_client = create_bigquery_client()

    for table in TABLES:
        supabase_ids = fetch_supabase_ids(table)
        bigquery_ids = fetch_bigquery_ids(bigquery_client, table)

        only_bigquery = sorted(bigquery_ids - supabase_ids)
        only_supabase = sorted(supabase_ids - bigquery_ids)

        print(
            f"{table}: "
            f"supabase={len(supabase_ids):,} "
            f"bigquery={len(bigquery_ids):,} "
            f"only_bigquery={len(only_bigquery):,} "
            f"only_supabase={len(only_supabase):,}"
        )

        output = build_mismatch_dataframe(only_bigquery, only_supabase)
        output_path = f"{table}_id_mismatch.csv"
        output.to_csv(output_path, index=False)
        print(f"Created {output_path}")


if __name__ == "__main__":
    main()
