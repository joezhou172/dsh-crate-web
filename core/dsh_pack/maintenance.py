"""停机后的桌面维护；执行器和日志位于目标 Profile 之外。"""
import contextlib
import io
import json
import os
import sys
from pathlib import Path
from .snapshot import Snapshot, inventory, save_json
from .incremental import rollback_committed, target_lock


def _restore(home, name, job_id, report):
    result = report.get('result', {})
    snapshots = result.get('snapshot', {})
    # 即使进程在 Core 已提交、result.json 尚未写回时退出，也能找到原事务。
    matches = []
    for journal in (home / '.dsh-pack/snapshots').glob('*/transaction.json'):
        transaction = json.loads(journal.read_text(encoding='utf-8'))
        if transaction.get('maintenanceJob') == job_id:
            matches.append((journal, transaction))
    if len(matches) > 1 or report.get('target', name) != name:
        raise ValueError('维护记录与目标不一致，已保留现场')
    if matches:
        journal, transaction = matches[0]
        if (transaction['target'] != name or Path(transaction['snapshots'][0]) != journal.parent
                or Path(snapshots.get('profile', journal.parent)) != journal.parent):
            raise ValueError('维护任务与提交快照不一致，已保留现场')
        if transaction['status'] == 'complete':
            rollback_committed(home, journal, transaction)
        elif transaction['status'] != 'restored':
            raise ValueError('维护事务尚未恢复，已保留现场')
        return
    # 兼容仅有目录快照的旧任务。含 Home 数据的提交需要原事务提供文件身份。
    if (result.get('plan', {}).get('portableData')
            or any(row['action'] in ('add', 'update') for row in result.get('incremental', {}).get('storage', []))):
        raise ValueError('缺少存储提交记录，无法确认恢复')
    for key in ('metadata', 'profile'):
        if snapshots.get(key):
            saved = Snapshot.reopen(home, snapshots[key])
            if saved.target.name != name or (saved.root / 'transaction.json').exists():
                raise ValueError('快照不属于当前维护任务，已保留现场')
            saved.rollback()


def run(job_path, rollback=False):
    job_path = Path(job_path).resolve()
    active = os.environ.pop('DSH_PACK_ACTIVE_PROFILE', None)
    previous = os.environ.get('DSH_PACK_MAINTENANCE_JOB')
    try:
        os.environ['DSH_PACK_MAINTENANCE_JOB'] = job_path.parent.name
        return _execute(job_path, rollback)
    finally:
        for key, value in (('DSH_PACK_ACTIVE_PROFILE', active), ('DSH_PACK_MAINTENANCE_JOB', previous)):
            if value is None:
                os.environ.pop(key, None)
            else:
                os.environ[key] = value


def _execute(job_path, rollback):
    job = json.loads(job_path.read_text(encoding='utf-8'))
    home = Path(job['home']).resolve()
    target = home / 'profiles' / job['target']
    from .importer import _validate_profile_name
    _validate_profile_name(job['target'])
    if job_path.parent.parent != home / '.dsh-pack' / 'maintenance':
        raise ValueError('维护任务路径越界')
    if (target / 'lock').exists():
        raise ValueError('目标仍有运行锁，未执行快照或导入')
    report_file = job_path.parent / 'result.json'
    if rollback:
        with target_lock(home, job['target'], rollback_job=job_path.parent.name):
            report = json.loads(report_file.read_text(encoding='utf-8')) if report_file.exists() else {}
            # Desktop 可能已确认启动，但还未来得及清理启动状态。保留这份确认和提交。
            if report.get('status') == 'ready':
                raise ValueError('此维护任务已确认启动，不能再次回滚')
            try:
                _restore(home, job['target'], job_path.parent.name, report)
                if report.get('before') is not None and inventory(target) != report['before']:
                    raise ValueError('恢复后的 Profile 与导入前不一致，已保留现场')
                report.update(status='restored', restored=True)
                report.pop('recoveryError', None)
                save_json(report_file, report)
                return report
            except Exception as error:
                report.update(status='recovery-failed', restored=False, recoveryError=str(error))
                save_json(report_file, report)
                raise
    from .cli import main
    def execute(args):
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            code = main(args)
        value = json.loads(out.getvalue())
        if code:
            raise RuntimeError(json.dumps(value, ensure_ascii=False))
        return value
    report = None
    try:
        with target_lock(home, job['target']):
            if report_file.exists():
                raise ValueError('此维护任务已有执行记录，请核对结果或执行恢复')
            report = {'status': 'snapshot', 'before': inventory(target), 'target': job['target']}
            save_json(report_file, report)
            # 前置快照在预览/安装之前完成。实际提交继续使用 Core 原有原子事务。
            before = Snapshot(home, target)
            report['preSnapshot'] = str(before.root)
            save_json(report_file, report)
        args = job['args']
        if '--incremental' in args:
            preview = execute([*args, '--plan-only'])
            report['plan'] = preview['plan']
            save_json(report_file, report)
            args = [*args, '--plan-token', preview['plan']['planToken']]
        result = execute(args)
        report.update(status='awaiting-boot', result=result)
        save_json(report_file, report)
        return report
    except Exception as error:
        if report is None:
            raise
        report.update(status='failed', error=str(error))
        save_json(report_file, report)
        try:
            run(job_path, rollback=True)
        except Exception as recovery:
            report.update(status='recovery-failed', recoveryError=str(recovery), restored=False)
            save_json(report_file, report)
        return json.loads(report_file.read_text(encoding='utf-8'))

if __name__ == '__main__':
    try:
        result = run(sys.argv[1], '--rollback' in sys.argv[2:])
        print(json.dumps({'status': result['status'], 'restored': result.get('restored')}, ensure_ascii=False))
        sys.exit(0 if result['status'] in ('awaiting-boot', 'restored') else 1)
    except Exception as error:
        print(json.dumps({'status': 'failed', 'error': str(error)}, ensure_ascii=False))
        sys.exit(1)
