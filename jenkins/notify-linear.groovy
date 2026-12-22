// Copy these two functions into a Jenkinsfile (outside the pipeline block) and call, for example,
//   notifyLinear('success', 'staging', 'owner/name', 'ENG')
// from post { success { ... } failure { ... } }. No library, plugin setting or script approval needed;
// only two credentials: linear-api-key (Secret text) and github-token (Secret text, Username with
// password or GitHub App). The notifier is downloaded pinned to a commit of
// github.com/Ho-Joon-Kim/linear-deploy-notify. Needs curl and docker where sh runs; on failure the
// build's own log file is read from JENKINS_HOME, so that part works when sh runs on the controller.
// Set HOST_WORKSPACE when Jenkins itself runs in a container, so docker mounts the host path.
// A failing notification never changes the build result.
def notifyLinear(String result, String deployEnv, String repo, String teamKeys = '') {
    def notifierRef = 'fafbd640e097287b14ab4a80094190af7f80db55'
    try {
        withEnv([
            "LN_RESULT=${result}",
            "LN_ENV=${deployEnv}",
            "LN_REPO=${repo}",
            "LN_KEYS=${teamKeys}",
            "LN_REF=${notifierRef}",
            "LN_MOUNT=${env.HOST_WORKSPACE ?: env.WORKSPACE}",
        ]) {
            withCredentials([string(credentialsId: 'linear-api-key', variable: 'LINEAR_API_KEY')]) {
                withGithubToken('github-token') {
                    sh '''
                        curl -fsSL -o .linear-notify.mjs \
                            "https://raw.githubusercontent.com/Ho-Joon-Kim/linear-deploy-notify/${LN_REF}/resources/linear-deploy-notify/notify-linear.mjs"
                        LOG_ARG=""
                        if [ "$LN_RESULT" = failure ]; then
                            # Build log file: jobs/<folder>/jobs/<job>/builds/N/log, or .../branches/<branch>/... for multibranch
                            job_dir="$JENKINS_HOME/jobs/$(echo "$JOB_NAME" | sed 's|/|/jobs/|g')"
                            mb_dir="$(echo "$job_dir" | sed 's|\\(.*\\)/jobs/|\\1/branches/|')"
                            for f in "$mb_dir/builds/$BUILD_NUMBER/log" "$job_dir/builds/$BUILD_NUMBER/log"; do
                                if [ -f "$f" ]; then
                                    cp "$f" .linear-notify.log
                                    LOG_ARG="-e LOG_FILE=/work/.linear-notify.log"
                                    break
                                fi
                            done
                            [ -n "$LOG_ARG" ] || echo "Linear notice: build log file not found, sending without it"
                        fi
                        docker run --rm -v "$LN_MOUNT:/work" -w /work \
                            -e LINEAR_API_KEY -e GITHUB_TOKEN \
                            -e GITHUB_REPO="$LN_REPO" -e GIT_COMMIT -e BUILD_URL -e BUILD_NUMBER \
                            -e RESULT="$LN_RESULT" -e DEPLOY_ENV="$LN_ENV" -e LINEAR_TEAM_KEYS="$LN_KEYS" \
                            $LOG_ARG node:22-bookworm-slim node .linear-notify.mjs \
                            || echo "Linear notification failed (non-fatal)"
                        rm -f .linear-notify.mjs .linear-notify.log
                    '''
                }
            }
        }
    } catch (e) {
        echo "Linear notification skipped: ${e.message}"
    }
}

// Binds GITHUB_TOKEN from a credential that may be Secret text, or Username with password / GitHub App
// (token in the password field).
def withGithubToken(String id, Closure body) {
    try {
        withCredentials([string(credentialsId: id, variable: 'GITHUB_TOKEN')]) {
            body()
        }
    } catch (e) {
        if (!(e.message ?: '').contains('was expected')) {
            throw e
        }
        withCredentials([usernamePassword(credentialsId: id, usernameVariable: 'GITHUB_USER', passwordVariable: 'GITHUB_TOKEN')]) {
            body()
        }
    }
}
