"""Command-line entry point for the DSH Pack core."""

from __future__ import annotations

import argparse
import json
import os
from pathlib import Path
from typing import Sequence

from .errors import DshPackError, ExportError, PackImportError
from .export import EMBEDDED, REFERENCE_ONLY, ExportOptions, PluginExportOptions, export_profile
from .importer import ImportOptions, create_import_plan, delete_profile, import_pack
from .preflight import PreflightContext, inspect_pack, render_text
from .verify import SubprocessVerifyAdapter, VerifyOptions, load_smoke_contracts, verify_profile


def _pnpm_command_from_environment() -> tuple[str, ...] | None:
    value = os.environ.get('DSH_PACK_PNPM_COMMAND')
    if not value:
        return None
    try:
        command = json.loads(value)
    except ValueError:
        command = None
    if not isinstance(command, list) or not command or not all(isinstance(item, str) and item and '\x00' not in item for item in command):
        raise PackImportError('DSH_PACK_PNPM_COMMAND must be a nonempty JSON argv array', stage='planning', code='PACKAGE_MANAGER_COMMAND_INVALID')
    return tuple(command)


def _host_bundles_from_environment():
    source = os.environ.get('DSH_PACK_HOST_BUNDLES_FILE')
    if not source:
        return None
    try:
        value = json.loads(Path(source).read_text(encoding='utf-8'))
        if value.get('schemaVersion') != 1 or not isinstance(value.get('bundles'), dict):
            raise ValueError('invalid host bundle evidence')
        return value['bundles']
    except (OSError, ValueError, TypeError, AttributeError) as error:
        raise PackImportError('cannot read explicit host Bundle evidence', stage='planning', code='HOST_BUNDLE_EVIDENCE_INVALID') from error


def _patch_adapter_from_environment() -> tuple[str, ...] | None:
    value = os.environ.get('DSH_PACK_PATCH_ADAPTER_COMMAND')
    if not value:
        return None
    try:
        command = json.loads(value)
        if not isinstance(command, list) or not command or not all(isinstance(item, str) and item and '\x00' not in item for item in command):
            raise ValueError('invalid adapter command')
        return tuple(command)
    except (ValueError, TypeError) as error:
        raise PackImportError('DSH_PACK_PATCH_ADAPTER_COMMAND must be an explicit JSON argv array', stage='planning', code='PROFILE_PATCH_ADAPTER_COMMAND_INVALID') from error


def _emit(value: dict, operation: str) -> None:
    from .diagnostics import envelope_fields
    payload = {**envelope_fields(operation=operation, status=str(value.get("status", "UNTESTED"))), **value}
    print(json.dumps(payload, ensure_ascii=False, indent=2, sort_keys=True))


def _plugin_inventory(values: list[str]) -> dict[str, str | None]:
    inventory: dict[str, str | None] = {}
    for value in values:
        if "@" in value[1:]:
            name, version = value.rsplit("@", 1)
            inventory[name] = version or None
        else:
            inventory[value] = None
    return inventory


def _context(args: argparse.Namespace) -> PreflightContext:
    environment: dict[str, dict[str, str]] = {}
    for section, version in (("dsh", args.dsh_version), ("node", args.node_version)):
        if version:
            environment[section] = {"version": version}
    if args.os_name or args.os_version:
        environment["os"] = {
            key: value
            for key, value in (("name", args.os_name), ("version", args.os_version))
            if value
        }
    available_plugins = None
    if getattr(args, 'check_reference_plugins', False) or getattr(args, 'plugin', []):
        available_plugins = _plugin_inventory(getattr(args, 'plugin', []))
    return PreflightContext(
        current_environment=environment,
        available_secrets=None if not args.no_process_secrets else set(),
        available_plugins=available_plugins,
        allow_network_reference_install=getattr(args, "allow_network_reference_install", False),
        allow_environment_difference=getattr(args, 'allow_environment_difference', False),
    )


def _inspect_parser(subparsers: argparse._SubParsersAction[argparse.ArgumentParser]) -> None:
    parser = subparsers.add_parser("inspect", help="read-only Pack preflight")
    parser.add_argument('--compatibility-policy', choices=('compatible', 'strict'), default='compatible')
    parser.add_argument("pack", help="input .dshcrate")
    parser.add_argument("--adapt-host", action="store_true", help="adapt supported DSH versions using verified target host artifacts")
    parser.add_argument("--json", action="store_true", help="emit machine-readable JSON")
    parser.add_argument("--dsh-version", help="current DSH version")
    parser.add_argument("--node-version", help="current Node version")
    parser.add_argument("--os-name", help="current OS name")
    parser.add_argument("--os-version", help="current OS version")
    parser.add_argument("--secret", action="append", default=[], help="declare an available Secret name")
    parser.add_argument("--plugin", action="append", default=[], metavar="NAME[@VERSION]", help="declare an installed reference-only plugin")
    parser.add_argument("--check-reference-plugins", action="store_true", help="treat --plugin values as the complete plugin inventory")
    parser.add_argument("--allow-network-reference-install", action="store_true", help="report supported missing reference-only sources as npm network installs")
    parser.add_argument("--no-process-secrets", action="store_true", help="do not use current process environment names")
    parser.set_defaults(handler=_run_inspect)


def _export_parser(subparsers: argparse._SubParsersAction[argparse.ArgumentParser]) -> None:
    parser = subparsers.add_parser("export", help="export an existing Profile into a .dshcrate")
    parser.add_argument("--profile", required=True, help="Profile directory")
    parser.add_argument("--output", required=True, help="output .dshcrate path")
    parser.add_argument("--json", action="store_true", help="emit machine-readable JSON")
    parser.add_argument("--environment-json", help="JSON object containing Pack environment")
    parser.add_argument("--dsh-version", default="unknown", help="DSH version evidence")
    parser.add_argument("--node-version", default="unknown", help="Node version evidence")
    parser.add_argument("--os-name", default="unknown", help="OS name evidence")
    parser.add_argument("--os-version", default="unknown", help="OS version evidence")
    parser.add_argument("--os-arch", default="unknown", help="OS architecture evidence")
    parser.add_argument("--embed", action="append", default=[], metavar="PLUGIN", help="embed one plugin artifact")
    parser.add_argument("--reference-only", action="append", default=[], metavar="PLUGIN", help="keep one plugin reference-only")
    parser.add_argument("--include-installed-bundles", action="store_true", help="include direct installed Bundle inventory in the exported Profile composition")
    parser.add_argument("--preset", choices=("share", "freeze", "custom"), default="custom")
    parser.add_argument("--data-selection-json", help="JSON array of explicitly selected data paths, kinds and owners")
    parser.add_argument("--plan-only", action="store_true", help="preview export contents without writing a Crate")
    parser.add_argument("--required-secret", action="append", default=[], metavar="NAME", help="record one required Secret name")
    parser.add_argument("--compression", choices=("fast", "compact"))
    parser.add_argument("--plugin-selection-json")
    parser.add_argument("--model-provider", action="append", default=[])
    parser.add_argument("--keep-workspace-paths", action=argparse.BooleanOptionalAction, default=False,
                        help="保留工作区绝对路径，分享时可能暴露本机目录")
    parser.add_argument("--freeze-preview", action="store_true")
    parser.set_defaults(handler=_run_export)


def _catalog_parser(subparsers):
    parser = subparsers.add_parser("export-catalog")
    parser.add_argument("--profile", required=True)
    parser.add_argument("--package")
    parser.add_argument('--details', action='store_true')
    parser.add_argument('--version')
    parser.add_argument("--json", action="store_true")
    parser.set_defaults(handler=_run_catalog)

def _run_catalog(args):
    try:
        from .export import _read_json_file, _profile_dependencies, _profile_bundles, _installed_package
        profile = Path(args.profile).resolve()
        if args.package:
            from .registry import versions, version_details
            payload = version_details(profile, args.package, version=args.version) if args.details else versions(profile, args.package)
        else:
            manifest = _read_json_file(profile / "package.json", "Profile")
            dependencies, bundles = _profile_dependencies(manifest), _profile_bundles(manifest)
            items = []
            for name in dict.fromkeys([*bundles, *dependencies]):
                _, package = _installed_package(profile, name, bundle=name in bundles)
                items.append({"name": name, "version": package.get("version", "unknown"),
                              "active": name in bundles, "official": name.startswith("@deepseek-ai/")})
            payload = {"plugins": items, "requestVersion": 2}
            from .model_api import project
            payload["modelProviders"] = project(profile, ())[2]
        _emit(payload, args.command)
        return 0
    except (DshPackError, OSError, ValueError) as error:
        _emit({"status": "failed", "error": {"message": str(error)}}, args.command)
        return 2

def _reference_sources(values: list[str]) -> dict[str, Path]:
    sources: dict[str, Path] = {}
    for value in values:
        if "=" not in value:
            raise ValueError("--reference-plugin must use NAME=PACKAGE_DIRECTORY")
        name, source = value.split("=", 1)
        if not name or not source:
            raise ValueError("--reference-plugin must use NAME=PACKAGE_DIRECTORY")
        sources[name] = Path(source)
    return sources


def _import_parser(subparsers: argparse._SubParsersAction[argparse.ArgumentParser]) -> None:
    parser = subparsers.add_parser("import", help="prepare a Pack as a new Profile")
    parser.add_argument('--compatibility-policy', choices=('compatible', 'strict'), default='compatible')
    parser.add_argument("pack", help="input .dshcrate")
    parser.add_argument("--adapt-host", action="store_true", help="adapt supported DSH versions using verified target host artifacts")
    parser.add_argument("--dsh-home", required=True, help="target isolated DSH_HOME")
    parser.add_argument("--json", action="store_true", help="emit machine-readable JSON")
    parser.add_argument("--dsh-version", help="current DSH version")
    parser.add_argument("--node-version", help="current Node version")
    parser.add_argument("--os-name", help="current OS name")
    parser.add_argument("--os-version", help="current OS version")
    parser.add_argument("--secret", action="append", default=[], help="declare an available Secret name")
    parser.add_argument("--no-process-secrets", action="store_true", help="do not use current process environment names")
    parser.add_argument("--offline", action="store_true", help="disable npm/GitHub fallback for missing reference-only plugins")
    parser.add_argument("--target-profile", help="requested target Profile name; new imports refuse duplicate names")
    parser.add_argument("--overwrite", action="store_true", help="replace the selected existing Profile after explicit confirmation")
    parser.add_argument("--confirm-overwrite", action="store_true", help="confirm the destructive overwrite operation")
    parser.add_argument("--incremental", choices=('add', 'update'))
    parser.add_argument("--plan-token", help="confirmed incremental preview fingerprint")
    parser.add_argument(
        "--reference-plugin",
        action="append",
        default=[],
        metavar="NAME=PACKAGE_DIR",
        help="install one reference-only plugin from a local package directory",
    )
    parser.add_argument("--plan-only", action="store_true", help="preflight and plan only; never write the target DSH_HOME")
    parser.set_defaults(handler=_run_import)


def _adapted_cli(args, callback):
    from .compatibility import adapted_pack
    try:
        with adapted_pack(args.pack, args.dsh_version, _host_bundles_from_environment(), os.environ.get('DSH_PACK_RUNTIME_MODULES')) as (path, report):
            adapted = argparse.Namespace(**vars(args))
            adapted.pack, adapted.adapt_host, adapted.compatibility = path, False, report
            return callback(adapted)
    except (DshPackError, OSError, ValueError) as error:
        _emit({"status": "failed", "error": error.as_dict() if isinstance(error, PackImportError) else {"message": str(error)}}, args.command)
        return 1


def _compatible_cli(args, callback):
    from .partial_import import compatible_pack
    try:
        environment = _context(args).current_environment
        with compatible_pack(args.pack, environment, _host_bundles_from_environment(), os.environ.get('DSH_PACK_RUNTIME_MODULES')) as (path, report):
            from .version_choices import read_audit
            from .pack import read
            choices = read_audit(read(args.pack))
            if choices:
                report['versionChoices'] = choices
                report['skippedPlugins'].extend({'name': c['name'], 'reason': 'USER_SKIPPED'} for c in choices['choices'] if c['action'] == 'skip')
            adapted = argparse.Namespace(**vars(args))
            adapted.pack, adapted.adapt_host = str(path), False
            adapted.compatibility_policy = 'strict'
            adapted.allow_environment_difference = True
            adapted.partial_report = report
            return callback(adapted)
    except (DshPackError, OSError, ValueError) as error:
        _emit({'status': 'failed', 'error': error.as_dict() if isinstance(error, (PackImportError, ExportError)) else {'message': str(error)}}, args.command)
        return 1


def _run_inspect(args: argparse.Namespace) -> int:
    from .version_choices import choice_report
    from .pack import read
    if getattr(args, 'compatibility_policy', 'strict') == 'compatible':
        return _compatible_cli(args, _run_inspect)
    if getattr(args, 'adapt_host', False):
        return _adapted_cli(args, _run_inspect)
    context = _context(args)
    if args.secret:
        available = set() if context.available_secrets is not None else set()
        if context.available_secrets is None:
            import os

            available.update(os.environ)
        available.update(args.secret)
        context = PreflightContext(
            current_environment=context.current_environment,
            available_secrets=available,
            available_plugins=context.available_plugins,
            allow_network_reference_install=context.allow_network_reference_install,
            allow_environment_difference=context.allow_environment_difference,
        )
    result = inspect_pack(args.pack, context=context)
    if args.json:
        from .partial_import import result_report
        payload = {**result.as_dict(), "compatibility": getattr(args, 'compatibility', None)}
        report = getattr(args, 'partial_report', None)
        if not report and not result.blockers:
            try:
                report = choice_report(read(args.pack))
            except (DshPackError, ValueError, OSError) as error:
                payload.update(status='failed', canContinue=False, error={'message': str(error)})
                _emit(payload, args.command)
                return 1
        if report:
            payload = result_report(payload, report)
        _emit(payload, args.command)
    else:
        print(render_text(result))
    return 1 if result.blockers else 0


def _export_environment(args: argparse.Namespace) -> dict[str, object]:
    if args.environment_json:
        value = json.loads(Path(args.environment_json).read_text(encoding="utf-8"))
        if not isinstance(value, dict):
            raise ValueError("environment JSON must contain an object")
        return value
    return {
        "schemaVersion": 1,
        "os": {"name": args.os_name, "version": args.os_version, "arch": args.os_arch},
        "node": {"version": args.node_version},
        "dsh": {"version": args.dsh_version},
    }


def _export_payload(result: object) -> dict[str, object]:
    # Keep this projection deliberately small and value-safe. PackData contains
    # artifact bytes, which must never be serialized into the UI/CLI response.
    export_result = result
    data = export_result.data  # type: ignore[attr-defined]
    return {
        "status": "exported",
        "path": str(export_result.path),  # type: ignore[attr-defined]
        "profile": data.manifest.get("profile"),
        "environment": data.manifest.get("environment"),
        "requiredSecrets": data.manifest.get("requiredSecrets", []),
        "plugins": data.plugins_lock.get("plugins", []),
        "artifactPaths": sorted(f"plugins/{name}" for name in data.plugin_artifacts),
        "dataInventory": data.manifest.get("dataInventory", []),
        "completeness": data.manifest.get("completeness", {}),
    }


def _run_export(args: argparse.Namespace) -> int:
    overlap = set(args.embed) & set(args.reference_only)
    if overlap:
        payload = {"status": "failed", "error": {"message": f"plugin selected for both --embed and --reference-only: {sorted(overlap)}"}}
        if args.json:
            _emit(payload, args.command)
        else:
            print(f"EXPORT FAIL: {payload['error']['message']}")
        return 2
    plugin_options = {name: PluginExportOptions(mode=EMBEDDED) for name in args.embed}
    plugin_options.update({name: PluginExportOptions(mode=REFERENCE_ONLY) for name in args.reference_only})
    try:
        options = ExportOptions(
                environment=_export_environment(args),
                compression=args.compression,
                selections=tuple(json.loads(Path(args.plugin_selection_json).read_text(encoding="utf-8"))) if args.plugin_selection_json else None,
                required_secrets=tuple(args.required_secret),
                model_providers=tuple(args.model_provider),
                keep_workspace_paths=args.keep_workspace_paths,
                plugin_options=plugin_options,
                include_installation_bundles=args.include_installed_bundles,
                export_mode=args.preset,
                data_selection=tuple(json.loads(Path(args.data_selection_json).read_text(encoding="utf-8"))) if args.data_selection_json else (),
            )
        if args.plan_only:
            from .size_preview import build_preview
            payload = build_preview(Path(args.profile), options=options, frozen_output=Path(args.output) if args.freeze_preview else None)
            _emit(payload, args.command)
            return 0
        result = export_profile(args.profile, args.output, options=options)
    except (DshPackError, OSError, ValueError, json.JSONDecodeError) as error:
        payload = {"status": "failed", "error": error.as_dict() if isinstance(error, ExportError) else {"message": str(error)}}
        if args.json:
            _emit(payload, args.command)
        else:
            print(f"EXPORT FAIL: {error}")
        return 2
    payload = _export_payload(result)
    if args.json:
        _emit(payload, args.command)
    else:
        print(f"EXPORT PASS: {result.path}")
    return 0


def _run_import(args: argparse.Namespace) -> int:
    from .version_choices import check_existing, choice_report
    from .pack import read
    try:
        data = read(args.pack)
        check_existing(data, args.dsh_home, args.target_profile, args.incremental)
        del data  # 后续适配和导入会重新读包，及时释放已解压的制品。
    except (DshPackError, ValueError, OSError) as error:
        _emit({'status': 'failed', 'error': error.as_dict() if isinstance(error, PackImportError) else {'message': str(error)}}, args.command)
        return 1
    if getattr(args, 'compatibility_policy', 'strict') == 'compatible':
        return _compatible_cli(args, _run_import)
    if getattr(args, 'adapt_host', False):
        return _adapted_cli(args, _run_import)
    environment: dict[str, dict[str, str]] = {}
    for section, version in (("dsh", args.dsh_version), ("node", args.node_version)):
        if version:
            environment[section] = {"version": version}
    if args.os_name or args.os_version:
        environment["os"] = {
            key: value
            for key, value in (("name", args.os_name), ("version", args.os_version))
            if value
        }
    available_secrets = set() if args.no_process_secrets else set(os.environ)
    available_secrets.update(args.secret)
    try:
        sources = _reference_sources(args.reference_plugin)
        options = ImportOptions(
            allow_environment_difference=getattr(args, 'allow_environment_difference', False),
            allow_partial_plugins=hasattr(args, 'partial_report'),
            compatibility_report=getattr(args, 'partial_report', None) or choice_report(read(args.pack)),
            pnpm_command=_pnpm_command_from_environment(),
            host_bundles=_host_bundles_from_environment(),
            patch_adapter_command=_patch_adapter_from_environment(),
            current_environment=environment,
            available_secrets=available_secrets,
            reference_plugin_sources=sources,
            allow_network_reference_install=not args.offline,
            target_profile_name=args.target_profile,
            overwrite_existing_profile=args.overwrite,
            overwrite_confirmation="OVERWRITE" if args.confirm_overwrite else None,
        )
        if args.incremental:
            import tempfile
            from .incremental import locked_plan, locked_execute
            if args.overwrite or not args.target_profile:
                raise ValueError('增量模式需要指定已有环境，不能同时覆盖')
            with tempfile.TemporaryDirectory(prefix='dsh-crate-incremental-') as directory:
                if args.plan_only:
                    preview, _, _ = locked_plan(args.pack, args.dsh_home, args.target_profile, args.incremental, options, directory)
                    payload = {'status': 'plan', 'plan': preview, 'canContinue': True}
                else:
                    payload = locked_execute(args.pack, args.dsh_home, args.target_profile, args.incremental, options, args.plan_token, directory)
                from .partial_import import result_report
                if getattr(args, 'partial_report', None) or choice_report(read(args.pack)):
                    payload = result_report(payload, getattr(args, 'partial_report', None) or choice_report(read(args.pack)))
                _emit({**payload, 'compatibility': getattr(args, 'compatibility', None)}, args.command)
                return 0
        if args.plan_only:
            plan = create_import_plan(args.pack, args.dsh_home, options=options)
            payload = {"status": "plan", "readOnly": True, "plan": plan.as_dict()}
            if getattr(args, 'partial_report', None) or choice_report(read(args.pack)):
                from .partial_import import result_report
                payload = result_report(payload, getattr(args, 'partial_report', None) or choice_report(read(args.pack)))
            if args.json:
                _emit(payload, args.command)
            else:
                print(f"Plan: {plan.profile_name}")
            return 0
        from .incremental import protected_import
        result = protected_import(args.pack, args.dsh_home, options)
    except (PackImportError, ValueError, OSError) as error:
        payload = {"status": "failed", "error": error.as_dict() if isinstance(error, PackImportError) else {"message": str(error)}}
        if args.json:
            _emit(payload, args.command)
        else:
            print(f"Import failed: {payload['error'].get('message', str(error))}")
        return 1
    if args.json:
        from .partial_import import result_report
        if getattr(args, 'partial_report', None) or choice_report(read(args.pack)):
            result = result_report(result, getattr(args, 'partial_report', None) or choice_report(read(args.pack)))
        _emit({**result, 'compatibility': getattr(args, 'compatibility', None)}, args.command)
    else:
        print(f"Status: {result['status']}")
        print(f"Profile: {result['profilePath']}")
        print(f"Metadata: {result['metadataPath']}")
        print(f"Installed plugins: {len(result['installedPlugins'])}")
    return 0


def _delete_parser(subparsers: argparse._SubParsersAction[argparse.ArgumentParser]) -> None:
    parser = subparsers.add_parser("delete-profile", help="delete one Profile after explicit confirmation")
    parser.add_argument("--dsh-home", required=True, help="DSH_HOME containing the Profile")
    parser.add_argument("--profile", required=True, help="Profile name under DSH_HOME/profiles")
    parser.add_argument("--confirm-delete", action="store_true", help="confirm the destructive deletion")
    parser.add_argument("--json", action="store_true", help="emit machine-readable JSON")
    parser.set_defaults(handler=_run_delete_profile)


def _run_delete_profile(args: argparse.Namespace) -> int:
    try:
        result = delete_profile(
            args.dsh_home,
            args.profile,
            confirmation="DELETE" if args.confirm_delete else None,
        )
    except PackImportError as error:
        payload = {"status": "failed", "error": error.as_dict()}
        if args.json:
            _emit(payload, args.command)
        else:
            print(f"Delete failed: {error}")
        return 1
    payload = result.as_dict()
    if args.json:
        _emit(payload, args.command)
    else:
        print(f"Deleted Profile: {result.profile_name}")
    return 0


def _verify_parser(subparsers: argparse._SubParsersAction[argparse.ArgumentParser]) -> None:
    parser = subparsers.add_parser("verify", help="verify a prepared Profile without changing it")
    parser.add_argument("--dsh-home", required=True, help="isolated DSH_HOME containing the prepared Profile")
    parser.add_argument("--profile", required=True, help="Profile name under DSH_HOME/profiles")
    parser.add_argument("--mode", choices=("web", "headless"), default="web", help="runtime surface to verify")
    parser.add_argument("--runner-config", help="JSON config for an explicit subprocess VerifyAdapter")
    parser.add_argument("--plugin-contract", action="append", default=[], help="JSON file containing one plugin Smoke Test contract")
    parser.add_argument("--json", action="store_true", help="emit machine-readable JSON")
    parser.add_argument("--dsh-version", help="current DSH version evidence")
    parser.add_argument("--node-version", help="current Node version evidence")
    parser.add_argument("--os-name", help="current OS name evidence")
    parser.add_argument("--os-version", help="current OS version evidence")
    parser.add_argument("--secret", action="append", default=[], help="declare an available Secret name")
    parser.add_argument("--no-process-secrets", action="store_true", help="do not use current process environment names")
    parser.set_defaults(handler=_run_verify)


def _run_verify(args: argparse.Namespace) -> int:
    environment: dict[str, dict[str, str]] = {}
    for section, version in (("dsh", args.dsh_version), ("node", args.node_version)):
        if version:
            environment[section] = {"version": version}
    if args.os_name or args.os_version:
        environment["os"] = {
            key: value
            for key, value in (("name", args.os_name), ("version", args.os_version))
            if value
        }
    available_secrets = set() if args.no_process_secrets else set(os.environ)
    available_secrets.update(args.secret)
    try:
        contracts = tuple(
            contract
            for path in args.plugin_contract
            for contract in load_smoke_contracts(path)
        )
        adapter = None
        if args.runner_config:
            config = json.loads(Path(args.runner_config).read_text(encoding="utf-8"))
            if not isinstance(config, dict):
                raise ValueError("runner config JSON must contain an object")
            if config.get('kind') == 'desktop':
                from .desktop_verify import DesktopVerifyAdapter
                adapter = DesktopVerifyAdapter(config)
            else:
                adapter = SubprocessVerifyAdapter(config)
        result = verify_profile(
            VerifyOptions(
                dsh_home=Path(args.dsh_home).resolve(),
                profile_name=args.profile,
                mode=args.mode,
                current_environment=environment,
                available_secret_names=frozenset(available_secrets),
                adapter=adapter,
                plugin_contracts=contracts,
            )
        )
    except (OSError, ValueError, json.JSONDecodeError) as error:
        payload = {"status": "FAIL", "error": {"message": str(error)}}
        if args.json:
            _emit(payload, args.command)
        else:
            print(f"Verify failed: {error}")
        return 1
    if args.json:
        _emit(result.as_dict(), args.command)
    else:
        print(f"Status: {result.status}")
        for step in result.steps:
            print(f"{step.status:9} {step.name}: {step.message}")
    return 0 if result.status == "PASS" else 1


def _run_version_choices(args):
    from .version_choices import prepare
    try:
        result = prepare(args.pack, args.output, json.loads(Path(args.choices_json).read_bytes()), Path(args.profile))
        _emit(result, args.command)
        return 0
    except (DshPackError, OSError, ValueError) as error:
        _emit({'status': 'failed', 'error': error.as_dict() if isinstance(error, PackImportError) else {'message': str(error)}}, args.command)
        return 1


def main(argv: Sequence[str] | None = None) -> int:
    parser = argparse.ArgumentParser(prog="dsh-crate", description="Portable DSH environment Crate tools")
    subparsers = parser.add_subparsers(dest="command", required=True)
    _inspect_parser(subparsers)
    _export_parser(subparsers)
    _catalog_parser(subparsers)
    choice = subparsers.add_parser('choose-import-versions')
    choice.add_argument('pack')
    choice.add_argument('--profile', required=True)
    choice.add_argument('--choices-json', required=True)
    choice.add_argument('--output', required=True)
    choice.add_argument('--json', action='store_true')
    choice.set_defaults(handler=_run_version_choices)
    _import_parser(subparsers)
    _delete_parser(subparsers)
    _verify_parser(subparsers)
    from .troubleshooting import configure_parser
    configure_parser(subparsers)
    args = parser.parse_args(argv)
    return args.handler(args)
