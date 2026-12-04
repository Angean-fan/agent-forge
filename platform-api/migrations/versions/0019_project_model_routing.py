"""add project.model_routing_json for per-project model pairing and bundles

Revision ID: 0019
Revises: 0018
"""

from __future__ import annotations

import sqlalchemy as sa
from alembic import op

revision = "0019"
down_revision = "0018"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.add_column(
        "project",
        sa.Column("model_routing_json", sa.Text(), nullable=True),
    )


def downgrade() -> None:
    op.drop_column("project", "model_routing_json")
