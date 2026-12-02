require 'psych'

module WindowsPythonPolicy
  # Inspect direct shell commands in run steps. Quoted arguments stay together
  # so flags in Python source or script arguments do not count as options.
  # Shell-computed executable names and changes to the process env are outside
  # this check. Workflow, job and step env declarations are checked separately.
  SEPARATORS = [';', '&&', '||', '|', '&', '$('].freeze
  SHELL_WORD = /"[^"]*"|'[^']*'|&&|\|\||\$\(|[;|&]|[^\s"';&|]+/
  PYTHON = %r{\A(?:.*[\\/])?(?:python(?:3(?:\.\d+)?)?|py)(?:\.exe)?\z}i

  def self.violations(source)
    workflow = Psych.safe_load(source, aliases: true)
    workflow_env = workflow['env'] || {}
    workflow.fetch('jobs', {}).flat_map do |name, job|
      next [] unless windows_job?(job)

      default_shell = job.dig('defaults', 'run', 'shell') || workflow.dig('defaults', 'run', 'shell')
      python_steps = job.fetch('steps', []).map do |step|
        next unless step['run']

        invocations = python_invocations(step.fetch('shell', default_shell).to_s)
        invocations = python_invocations(step['run']) if invocations.empty?
        [step, invocations] unless invocations.empty?
      end.compact
      next [] if python_steps.empty?

      problems = []
      workflow_utf8 = workflow_env['PYTHONUTF8'] == '1'
      unless workflow_utf8
        problems << "#{name}: set workflow env PYTHONUTF8: '1' for Python on Windows"
      end
      job_env = workflow_env.merge(job['env'] || {})
      python_steps.each do |step, invocations|
        step_name = "#{name} / #{step.fetch('name', step['run'].lines.first.strip)}"
        env = job_env.merge(step['env'] || {})
        if workflow_utf8 && env['PYTHONUTF8'] != '1'
          problems << "#{step_name}: PYTHONUTF8 is overridden; keep UTF-8 enabled"
        end
        encoding = env['PYTHONIOENCODING'].to_s.split(':', 2).first.to_s.downcase.delete('-_')
        unless encoding.empty? || encoding == 'utf8'
          problems << "#{step_name}: PYTHONIOENCODING overrides UTF-8 on the standard streams"
        end
        if invocations.any? { |args| explicit_utf8_required?(args) }
          problems << "#{step_name}: " \
                      'Python -I and -E need explicit -X utf8 before the script or -m/-c; keep UTF-8 enabled'
        end
      end
      problems
    end
  end

  def self.windows_job?(job)
    runners = job['runs-on']
    if runners.is_a?(Hash)
      return true unless runners.key?('labels')

      runners = runners['labels']
    end
    Array(runners).any? do |runner|
      if (match = runner.to_s.match(/\A\$\{\{\s*matrix\.([\w-]+)\s*\}\}\z/))
        matrix = job.dig('strategy', 'matrix') || {}
        next true unless matrix.is_a?(Hash)

        includes = matrix['include'] || []
        next true unless includes.is_a?(Array) && includes.all? { |row| row.is_a?(Hash) }

        key = match[1]
        labels = Array(matrix[key]) + includes.map { |row| row[key] }.compact
        labels.empty? || labels.any? { |label| windows_label?(label) }
      else
        windows_label?(runner)
      end
    end
  end

  def self.windows_label?(label)
    # Unknown expressions can resolve to Windows. Matrix excludes can only
    # narrow the set, so keep the conservative result.
    label.to_s.match?(/\Awindows(?:-|\z)|\$\{\{/i)
  end

  def self.python_invocations(script)
    script.gsub(/[\\`]\r?\n/, ' ').lines.flat_map do |line|
      words = line.scan(SHELL_WORD).take_while { |word| !word.start_with?('#') }
      words.slice_after { |word| SEPARATORS.include?(word) }.map do |command|
        command.pop if SEPARATORS.include?(command.last)
        command.shift if command.first == 'env'
        command.shift while command.first.to_s.match?(/\A\w+=/)
        interpreter = unquote(command.shift)
        next unless PYTHON.match?(interpreter)

        command.shift if interpreter.match?(%r{(?:\A|[\\/])py(?:\.exe)?\z}i) &&
                         command.first.to_s.match?(/\A-3(?:\.\d+)?\z/)
        command
      end.compact
    end
  end

  def self.unquote(word)
    word.to_s.sub(/\A(['"])(.*)\1\z/, '\2')
  end

  def self.explicit_utf8_required?(args)
    ignores_env = false
    utf8 = nil
    args = args.dup
    until args.empty?
      argument = unquote(args.shift)
      break if argument == '-' # Read the script from stdin.

      option = argument.match(/\A-([bBdEiIOPqRsSuvx]*)([WXcm]?)(.*)\z/)
      break unless option && (!option[2].empty? || option[3].empty?)

      ignores_env ||= option[1].match?(/[IE]/)
      case option[2]
      when 'c', 'm'
        break
      when 'W', 'X'
        value = option[3].empty? ? unquote(args.shift) : option[3]
        # CPython config uses the first UTF-8 option if supplied more than once.
        if option[2] == 'X' && utf8.nil? && %w[utf8 utf8=0 utf8=1].include?(value)
          utf8 = value != 'utf8=0'
        end
      end
    end
    utf8 == false || (ignores_env && utf8.nil?)
  end
end
