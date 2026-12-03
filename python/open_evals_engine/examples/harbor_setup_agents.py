"""Harbor 0.22 controls for an offline task with a separate setup script."""

import re
from pathlib import Path
from shlex import quote

from harbor.agents.base import BaseAgent
from harbor.agents.nop import NopAgent
from harbor.agents.oracle import OracleAgent
from harbor.environments.base import BaseEnvironment
from harbor.models.agent.context import AgentContext
from harbor.models.task.config import NetworkMode
from harbor.models.trial.paths import TrialPaths
from harbor.publisher.packager import Packager


_FILE_NAME = re.compile(r"[a-zA-Z0-9][a-zA-Z0-9_.-]{0,62}")
_STAGING_DIR = re.compile(r"/tmp/open-evals-harbor\.[a-zA-Z0-9]{8}")


class _WorkspaceSetup:
    SUPPORTS_WINDOWS = False

    def __init__(
        self, *, setup_script: str, stage_files: list[str] | None = None, **kwargs
    ):
        if not isinstance(setup_script, str) or not re.fullmatch(
            r"[a-zA-Z0-9][a-zA-Z0-9_.-]{0,59}\.sh", setup_script
        ):
            raise ValueError("Use the approved setup script's filename")
        if stage_files is not None and (
            not isinstance(stage_files, list)
            or len(stage_files) > 16
            or any(
                not isinstance(name, str) or not _FILE_NAME.fullmatch(name)
                for name in stage_files
            )
            or len(set(stage_files)) != len(stage_files)
            or setup_script in stage_files
        ):
            raise ValueError(
                "Use distinct task environment filenames for setup fixtures"
            )
        super().__init__(**kwargs)
        self._setup_script = setup_script
        self._stage_files = (
            None if stage_files is None else (setup_script, *stage_files)
        )

    async def setup(self, environment: BaseEnvironment) -> None:
        if (
            environment.network_policy.network_mode != NetworkMode.NO_NETWORK
            or not environment.capabilities.disable_internet
        ):
            raise RuntimeError("Setup controls require an offline Harbor environment")
        if self._stage_files is None:
            await self._run_setup(environment, "./" + self._setup_script)
            return

        root = environment.environment_dir.resolve()
        sources = [root / name for name in self._stage_files]
        if any(source.is_symlink() or not source.is_file() for source in sources):
            raise ValueError(
                "Setup requires regular files from the active task environment"
            )
        if not set(sources).issubset(Packager.collect_files(root.parent)):
            raise ValueError("Setup files must be included in the Harbor task package")
        result = await environment.exec(
            "mktemp -d /tmp/open-evals-harbor.XXXXXXXX", timeout_sec=10
        )
        directory = (result.stdout or "").strip()
        if result.return_code != 0 or not _STAGING_DIR.fullmatch(directory):
            raise RuntimeError("Could not create an isolated workspace setup directory")
        try:
            for source in sources:
                await environment.upload_file(source, f"{directory}/{source.name}")
            await self._run_setup(environment, f"{directory}/{self._setup_script}")
        finally:
            cleanup = await environment.exec(
                "rm -rf -- " + quote(directory), timeout_sec=10
            )
            if cleanup.return_code != 0:
                raise RuntimeError(
                    "Could not remove the temporary workspace setup files"
                )

    @staticmethod
    async def _run_setup(environment: BaseEnvironment, script: str) -> None:
        result = await environment.exec(command="bash " + quote(script), timeout_sec=30)
        if result.return_code != 0:
            raise RuntimeError(f"Workspace setup exited with {result.return_code}")


class SetupOracle(_WorkspaceSetup, BaseAgent):
    """Initialize the workspace, then run the task's original solution."""

    def __init__(
        self,
        *,
        task_directory: str | None = None,
        agent_timeout_sec: float | None = None,
        **kwargs,
    ):
        task_path = Path(task_directory) if task_directory is not None else None
        if task_path is not None and not task_path.is_absolute():
            raise ValueError("Use the absolute path to the same approved Harbor task")
        super().__init__(**kwargs)
        self._task_path = task_path
        self._agent_timeout_sec = agent_timeout_sec
        self._oracle: OracleAgent | None = None

    @staticmethod
    def name() -> str:
        return "open-evals-setup-oracle"

    def version(self) -> str:
        return "1.0.0"

    async def setup(self, environment: BaseEnvironment) -> None:
        environment_path = environment.environment_dir.resolve()
        task_path = (
            environment_path.parent
            if self._task_path is None
            else self._task_path.resolve()
        )
        if task_path / "environment" != environment_path:
            raise RuntimeError("The solution directory differs from the running task")
        oracle = OracleAgent(
            task_dir=task_path,
            trial_paths=TrialPaths(trial_dir=self.logs_dir.parent),
            logs_dir=self.logs_dir,
            model_name=self.model_name,
            extra_env=self.extra_env,
            logger=self.logger,
            agent_timeout_sec=self._agent_timeout_sec,
        )
        await super().setup(environment)
        self._oracle = oracle

    async def run(
        self, instruction: str, environment: BaseEnvironment, context: AgentContext
    ) -> None:
        if self._oracle is None:
            raise RuntimeError("Run workspace setup before invoking the oracle")
        await self._oracle.run(instruction, environment, context)


class SetupNop(_WorkspaceSetup, NopAgent):
    """Initialize the same workspace and leave the task unsolved."""

    @staticmethod
    def name() -> str:
        return "open-evals-setup-nop"
