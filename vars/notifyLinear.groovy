// Jenkins shared library step. Load this repo as a Global Pipeline Library (e.g. named linear-notify), then:
//   @Library('linear-notify@v1') _
//   post {
//     success { notifyLinear(result: 'success', environment: 'staging', repo: 'owner/name', teamKeys: 'ENG') }
//     failure { notifyLinear(result: 'failure', environment: 'staging', repo: 'owner/name', teamKeys: 'ENG') }
//   }
// Needs docker on the agent and two credentials (ids below, overridable): linear-api-key as Secret text,
// github-token as Secret text, Username with password or GitHub App (token in the password field).
// Set HOST_WORKSPACE when Jenkins itself runs in a container, so docker mounts the host path.
// The script never fails the build; problems are only echoed.
def call(Map args) {
    String result = args.result
    String environment = args.environment
    String repo = args.repo
    String teamKeys = args.teamKeys ?: ''
    String linearCred = args.linearCredentialsId ?: 'linear-api-key'
    String githubCred = args.githubCredentialsId ?: 'github-token'
    String image = args.nodeImage ?: 'node:22-bookworm-slim'

    try {
        writeFile file: '.linear-notify.mjs', text: libraryResource('linear-deploy-notify/notify-linear.mjs')
        String logArg = ''
        if (result == 'failure') {
            try {
                writeFile file: '.linear-notify.log', text: currentBuild.rawBuild.getLog(100000).join('\n')
                logArg = '-e LOG_FILE=/work/.linear-notify.log'
            } catch (e) {
                echo "Could not read the console log: ${e.message}"
            }
        }
        String mount = env.HOST_WORKSPACE ?: env.WORKSPACE
        withCredentials([string(credentialsId: linearCred, variable: 'LINEAR_API_KEY')]) {
          withGithubToken(githubCred) {
            sh """
                docker run --rm \\
                    -v "${mount}:/work" -w /work \\
                    -e LINEAR_API_KEY -e GITHUB_TOKEN \\
                    -e GITHUB_REPO='${repo}' \\
                    -e GIT_COMMIT='${env.GIT_COMMIT}' \\
                    -e RESULT='${result}' \\
                    -e DEPLOY_ENV='${environment}' \\
                    -e BUILD_URL='${env.BUILD_URL}' \\
                    -e BUILD_NUMBER='${env.BUILD_NUMBER}' \\
                    -e LINEAR_TEAM_KEYS='${teamKeys}' \\
                    ${logArg} \\
                    ${image} node .linear-notify.mjs \\
                    || echo "Linear notification failed (non-fatal)"
                rm -f .linear-notify.mjs .linear-notify.log
            """
          }
        }
    } catch (e) {
        echo "Linear notification skipped: ${e.message}"
    }
}

// Binds GITHUB_TOKEN from Secret text, or from Username with password / GitHub App (password field).
private def withGithubToken(String id, Closure body) {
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
