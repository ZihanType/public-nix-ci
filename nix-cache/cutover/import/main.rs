use std::process::ExitCode;

use nixcache::rebuild::cutover;

#[tokio::main]
async fn main() -> ExitCode {
    if cutover::run().await.is_err() {
        // 外部服务错误可携带私有路径和请求地址，测试与工作流只输出同一句提示。
        eprintln!("迁移校验未通过，已停止。");
        return ExitCode::FAILURE;
    }
    ExitCode::SUCCESS
}
