require 'minitest/autorun'
require_relative 'windows_python_policy'

class WindowsPythonPolicyTest < Minitest::Test
  WORKFLOWS = File.expand_path('../.github/workflows/*.{yml,yaml}', __dir__)

  def test_repository_workflows
    files = Dir.glob(WORKFLOWS)
    refute_empty files
    violations = files.flat_map do |path|
      WindowsPythonPolicy.violations(File.read(path)).map { |message| "#{File.basename(path)}: #{message}" }
    end
    assert_empty violations, violations.join("\n")
  end

  def test_new_workflow_requires_workflow_env_for_windows_even_with_job_env
    workflow = <<~YAML
      jobs:
        diagnostic:
          runs-on: windows-latest
          env: { PYTHONUTF8: '1' }
          steps:
            - run: python report.py
    YAML
    assert_match(/diagnostic.*workflow.*PYTHONUTF8/, WindowsPythonPolicy.violations(workflow).join)
    assert_empty WindowsPythonPolicy.violations("env: { PYTHONUTF8: '1' }\n" + workflow)
  end

  def test_matrix_include_and_reused_steps
    workflow = <<~YAML
      jobs:
        linux:
          runs-on: ubuntu-latest
          steps: &steps
            - run: python3.12 report.py
        native:
          strategy:
            matrix:
              include:
                - os: macos-latest
                - os: windows-latest
          runs-on: ${{ matrix.os }}
          steps: *steps
    YAML
    violations = WindowsPythonPolicy.violations(workflow)
    assert_equal 1, violations.size
    assert_match(/native.*PYTHONUTF8/, violations.first)
    assert_empty WindowsPythonPolicy.violations(workflow.sub('steps: *steps', 'steps: [{run: echo python}]'))
  end

  def test_unresolved_runner_labels_require_workflow_utf8
    runners = [
      { 'runs-on' => '${{ inputs.os }}' },
      { 'runs-on' => '${{ matrix.os }}', 'strategy' => { 'matrix' => '${{ fromJSON(inputs.m) }}' } },
      { 'runs-on' => '${{ matrix.os }}', 'strategy' => { 'matrix' => { 'arch' => ['x64'] } } },
      { 'runs-on' => { 'group' => 'hosted', 'labels' => ['windows-latest'] } },
      { 'runs-on' => { 'group' => 'hosted' } },
    ]
    runners.each do |runner|
      job = runner.merge('steps' => [{ 'run' => 'python report.py' }])
      workflow = { 'jobs' => { 'diagnostic' => job } }
      assert_match(/diagnostic.*workflow.*PYTHONUTF8/, WindowsPythonPolicy.violations(Psych.dump(workflow)).join,
                   runner.inspect)
    end
    linux = { 'runs-on' => { 'group' => 'hosted', 'labels' => ['ubuntu-latest'] },
              'steps' => [{ 'run' => 'python report.py' }] }
    assert_empty WindowsPythonPolicy.violations(Psych.dump('jobs' => { 'linux' => linux }))
  end

  def test_dynamic_matrix_includes_can_add_windows_to_a_linux_axis
    rows = '${{ fromJSON(needs.plan.outputs.rows) }}'
    matrix = { 'os' => ['ubuntu-latest'] }
    job = { 'runs-on' => '${{ matrix.os }}', 'strategy' => { 'matrix' => matrix },
            'steps' => [{ 'run' => 'python report.py' }] }
    workflow = { 'jobs' => { 'diagnostic' => job } }
    [rows, [rows]].each do |include_rows|
      matrix['include'] = include_rows
      assert_match(/diagnostic.*workflow.*PYTHONUTF8/, WindowsPythonPolicy.violations(Psych.dump(workflow)).join)
    end
    matrix['include'] = [{ 'os' => 'ubuntu-24.04' }]
    assert_empty WindowsPythonPolicy.violations(Psych.dump(workflow))
  end

  def test_environment_ignoring_flags_require_explicit_interpreter_utf8
    ['python -I', 'python3 -BE', '& py -3.12 -EI', 'python.exe -E'].each do |command|
      assert_match(/explicit.*-X utf8/, violations_for("#{command} report.py").join)
      assert_match(/explicit.*-X utf8/, violations_for("#{command} report.py -X utf8").join)
      assert_match(/explicit.*-X utf8/, violations_for("#{command} - -X utf8").join)
      assert_match(/explicit.*-X utf8/, violations_for("#{command} -X utf8=0 -X utf8 report.py").join)
      assert_empty violations_for("#{command} -X utf8 report.py")
    end
    assert_empty violations_for('python -Xutf8 -I report.py -E')
    assert_empty violations_for('python -X utf8=1 -E report.py')
    assert_empty violations_for(%q(python -I -X "utf8" report.py))
    assert_empty violations_for('python report.py -I')
    assert_empty violations_for('python -c "print(\x27-I\x27)"')
  end

  def test_direct_command_prefixes_and_continuations_preserve_interpreter_flags
    ["python \\\n-I report.py", 'env python -I report.py', 'TRACE=1 python -I report.py',
     'python -W ignore -I report.py'].each do |command|
      assert_match(/explicit.*-X utf8/, violations_for(command).join, command)
    end
  end

  def test_checks_every_invocation_in_a_step
    assert_match(/explicit.*-X utf8/, violations_for('python first.py && python -I second.py').join)
  end

  def test_explicit_interpreter_disable_can_defeat_workflow_env
    assert_match(/explicit.*-X utf8/, violations_for('python -X utf8=0 report.py').join)
  end

  def test_environment_overrides_cannot_defeat_utf8_in_windows_python_steps
    step = { 'run' => 'python report.py' }
    job = { 'runs-on' => 'windows-latest', 'steps' => [step] }
    workflow = { 'env' => { 'PYTHONUTF8' => '1' }, 'jobs' => { 'diagnostic' => job } }
    [job, step].each do |scope|
      scope['env'] = { 'PYTHONUTF8' => '0' }
      assert_match(/PYTHONUTF8.*overrid/, WindowsPythonPolicy.violations(Psych.dump(workflow)).join)
      scope.delete('env')
    end
    [workflow, job, step].each do |scope|
      (scope['env'] ||= {})['PYTHONIOENCODING'] = 'cp1252'
      assert_match(/PYTHONIOENCODING.*overrid/, WindowsPythonPolicy.violations(Psych.dump(workflow)).join)
      scope['env'].delete('PYTHONIOENCODING')
    end
    job['env'] = { 'PYTHONUTF8' => '0', 'PYTHONIOENCODING' => 'cp1252' }
    step['env'] = { 'PYTHONUTF8' => '1', 'PYTHONIOENCODING' => 'UTF-8:strict' }
    assert_empty WindowsPythonPolicy.violations(Psych.dump(workflow))
  end

  def test_empty_yaml_environment_is_equivalent_to_no_environment
    step = { 'run' => 'python report.py', 'env' => nil }
    job = { 'runs-on' => 'windows-latest', 'env' => nil, 'steps' => [step] }
    workflow = { 'env' => nil, 'jobs' => { 'diagnostic' => job } }
    assert_match(/diagnostic.*workflow.*PYTHONUTF8/, WindowsPythonPolicy.violations(Psych.dump(workflow)).join)
    workflow['env'] = { 'PYTHONUTF8' => '1' }
    assert_empty WindowsPythonPolicy.violations(Psych.dump(workflow))
  end

  def test_python_step_shell
    workflow = <<~YAML
      jobs:
        diagnostic:
          runs-on: windows-latest
          defaults:
            run:
              shell: python
          steps:
            - run: print(42)
    YAML
    assert_match(/diagnostic.*PYTHONUTF8/, WindowsPythonPolicy.violations(workflow).join)
    assert_empty WindowsPythonPolicy.violations("env: { PYTHONUTF8: '1' }\n" + workflow)
    isolated = workflow.sub('shell: python', 'shell: python -I {0}')
    assert_match(/explicit.*-X utf8/, WindowsPythonPolicy.violations(isolated).join)

    workflow_default = <<~YAML
      defaults:
        run:
          shell: python -I {0}
      jobs:
        diagnostic:
          runs-on: windows-latest
          steps:
            - run: print(42)
    YAML
    assert_match(/explicit.*-X utf8/, WindowsPythonPolicy.violations(workflow_default).join)
  end

  private

  def violations_for(command)
    job = { 'runs-on' => '${{ matrix.os }}',
            'strategy' => { 'matrix' => { 'os' => %w[macos-latest windows-latest] } },
            'steps' => [{ 'run' => command }] }
    WindowsPythonPolicy.violations(Psych.dump('env' => { 'PYTHONUTF8' => '1' }, 'jobs' => { 'diagnostic' => job }))
  end
end
