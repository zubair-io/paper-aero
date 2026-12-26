# Makes a project that holds only the UI tests: gem install xcodeproj && ruby generate.rb
require "xcodeproj"
require "fileutils"

Dir.chdir(__dir__)
FileUtils.rm_rf("Checks.xcodeproj")
project = Xcodeproj::Project.new("Checks.xcodeproj")
target = project.new_target(:ui_test_bundle, "Checks", :ios, "17.4")
group = project.main_group.new_group("UITests", "UITests")
target.add_file_references(Dir["UITests/*.swift"].sort.map { |path| group.new_file(File.basename(path)) })
target.build_configurations.each do |configuration|
  configuration.build_settings.merge!({
    "GENERATE_INFOPLIST_FILE" => "YES", "SWIFT_VERSION" => "6.0", "TARGETED_DEVICE_FAMILY" => "1",
    "PRODUCT_BUNDLE_IDENTIFIER" => "aero.paper.gpui.checks",
  })
end
scheme = Xcodeproj::XCScheme.new
scheme.add_test_target(target)
scheme.save_as(project.path, "Checks", true)
project.save
